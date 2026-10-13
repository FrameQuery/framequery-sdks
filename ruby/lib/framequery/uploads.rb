# frozen_string_literal: true

require "pathname"

module FrameQuery
  # Direct uploads to Google Cloud Storage (DESIGN.md section 9).
  #
  # The signed headers the API returned are sent verbatim on the single PUT and on the resumable
  # session start, never on chunk requests; nothing else (API key, default headers) reaches
  # storage. Sources are never read whole: files are read range by range, streams keep at most
  # one chunk plus one byte buffered.
  module Uploads
    CHUNK_GRANULARITY = 256 * 1024
    DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024
    DEFAULT_RESUMABLE_THRESHOLD = 32 * 1024 * 1024
    MAX_RETRIES = 5
    TIMEOUT = 600
    PIECE = 1024 * 1024
    INITIAL_BACKOFF = 0.5
    MAX_BACKOFF = 8.0
    JITTER = 0.25

    module_function

    # Rounds up to a multiple of 256 KiB (GCS requires it for every chunk but the last).
    def round_chunk_size(size)
      raise ArgumentError, "chunk_size must be positive" unless size.to_i.positive?

      (size.to_i + CHUNK_GRANULARITY - 1) / CHUNK_GRANULARITY * CHUNK_GRANULARITY
    end

    # The source's base name, else "upload.bin".
    def default_file_name(source)
      path =
        if source.is_a?(String) || source.is_a?(Pathname)
          source.to_s
        elsif source.respond_to?(:path) && source.path.is_a?(String)
          source.path
        end
      return "upload.bin" if path.nil? || path.empty? || path.start_with?("<")

      name = File.basename(path)
      name.empty? ? "upload.bin" : name
    end

    # Opens a path (String or Pathname), a seekable IO (File, StringIO, Tempfile), a read-only IO
    # or an Enumerable of String chunks. +size_hint+ is the length of a stream.
    def open_source(source, size_hint = nil)
      if source.is_a?(String) || source.is_a?(Pathname)
        FileSource.new(path: source.to_s)
      elsif source.respond_to?(:read)
        seekable_io?(source) ? FileSource.new(io: source) : StreamSource.new(source, size_hint)
      elsif source.respond_to?(:each)
        StreamSource.new(source.each, size_hint)
      else
        raise ArgumentError, "file must be a path, an IO or an Enumerable of String chunks (got #{source.class})"
      end
    end

    def seekable_io?(io)
      return false unless io.respond_to?(:seek) && io.respond_to?(:pos) && io.respond_to?(:size)
      return false if io.respond_to?(:stat) && !io.stat.file?

      io.pos
      true
    rescue StandardError
      false
    end

    # A seekable source: a path (opened by us) or a seekable IO (read from its current position).
    class FileSource
      attr_reader :size

      def initialize(path: nil, io: nil)
        if path
          @path = path
          @size = File.size(path)
          @base = 0
        else
          @io = io
          @base = io.pos
          @size = io.size - @base
        end
      end

      def seekable?
        true
      end

      # Up to +length+ bytes at +pos+ ("" at the end).
      def read_at(pos, length)
        io = handle
        io.seek(@base + pos)
        data = io.read(length)
        data ? data.b : +""
      end

      def close
        return unless @path && @io

        @io.close
        @io = nil
      end

      private

      def handle
        @io ||= File.open(@path, "rb")
      end
    end

    # A non-seekable source: an IO without seek, or an Enumerator of String chunks.
    class StreamSource
      attr_reader :size

      def initialize(source, size)
        @source = source
        @size = size
        @pending = String.new(encoding: Encoding::BINARY)
        @done = false
      end

      def seekable?
        false
      end

      # Up to +length+ bytes (fewer only at the end; "" at the end).
      def read(length)
        if @source.respond_to?(:read)
          out = String.new(encoding: Encoding::BINARY)
          while out.bytesize < length
            data = @source.read(length - out.bytesize)
            break if data.nil? || data.empty?

            out << data.b
          end
          return out
        end
        until @pending.bytesize >= length || @done
          begin
            piece = @source.next
            @pending << piece.to_s.b
          rescue StopIteration
            @done = true
          end
        end
        out = @pending.byteslice(0, length) || +""
        @pending = @pending.byteslice(length, @pending.bytesize) || String.new(encoding: Encoding::BINARY)
        out
      end

      def close; end
    end

    # Streams bytes [start, finish) of a FileSource as a request body.
    class RangeReader
      def initialize(source, start, finish)
        @source = source
        @pos = start
        @finish = finish
      end

      def read(length = nil, outbuf = nil)
        remaining = @finish - @pos
        if remaining <= 0
          outbuf&.replace("")
          return length.nil? || length.zero? ? (outbuf || +"") : nil
        end
        data = @source.read_at(@pos, length.nil? ? remaining : [length, remaining].min)
        raise UploadError.new("The file ended at byte #{@pos}, before its size", offset: @pos) if data.empty?

        @pos += data.bytesize
        outbuf ? outbuf.replace(data) : data
      end
    end

    # Streams a whole StreamSource as a request body, counting the bytes.
    class StreamReader
      attr_reader :sent

      def initialize(source)
        @source = source
        @sent = 0
      end

      def read(length = nil, outbuf = nil)
        data = @source.read(length || PIECE)
        if data.empty?
          outbuf&.replace("")
          return length.nil? ? (outbuf || +"") : nil
        end
        @sent += data.bytesize
        outbuf ? outbuf.replace(data) : data
      end
    end

    # The outcome of one storage request.
    Outcome = Struct.new(:status, :headers, :error, keyword_init: true) do
      def ok?
        [200, 201].include?(status)
      end

      # 412: the signed x-goog-if-generation-match: 0 precondition failed, so the object is already
      # stored (a retried or replayed upload of a single-use URL). The upload is complete.
      def exists?
        status == 412
      end

      def resume_incomplete?
        status == 308
      end

      def retryable?
        error || status == 408 || status == 429 || (500..599).cover?(status)
      end

      # The next offset from a 308's "Range: bytes=0-<n>" (no header: nothing persisted).
      def persisted
        match = /bytes=(\d+)-(\d+)/.match(headers.to_h["range"].to_s)
        match ? match[2].to_i + 1 : 0
      end

      def failure(offset, what)
        if error
          UploadError.new("#{what} failed: #{error.message}", status: nil, offset: offset)
        else
          UploadError.new("#{what} failed with HTTP #{status} at byte #{offset}", status: status, offset: offset)
        end
      end
    end

    # Runs the upload plan against a transport.
    class Uploader
      def initialize(transport, clock, logger = nil)
        @transport = transport
        @clock = clock
        @logger = logger
      end

      def upload(put_url, resumable_url, headers, source, chunk_size, threshold, on_progress = nil)
        small = source.size && source.size <= threshold
        if small || resumable_url.nil? || resumable_url.empty?
          upload_single(put_url, headers, source, on_progress)
        else
          upload_resumable(resumable_url, headers, source, chunk_size, on_progress)
        end
      end

      # One PUT with the signed headers, retried from byte 0 when the source is seekable.
      def upload_single(url, headers, source, on_progress = nil)
        failures = 0
        loop do
          hdrs = headers.dup
          counter = nil
          if source.seekable?
            hdrs["Content-Length"] = source.size.to_s
            body_stream = RangeReader.new(source, 0, source.size)
          else
            counter = StreamReader.new(source)
            body_stream = counter
            if source.size
              hdrs["Content-Length"] = source.size.to_s
            else
              hdrs["Transfer-Encoding"] = "chunked"
            end
          end
          out = send_request("PUT", url, hdrs, body_stream: body_stream)
          if out.ok? || out.exists?
            sent = source.size || counter.sent
            report(on_progress, sent, sent)
            return
          end
          if source.seekable? && out.retryable? && failures < MAX_RETRIES
            failures += 1
            @clock.sleep(backoff(failures))
            next
          end
          raise out.failure(0, "Upload")
        end
      end

      private

      def upload_resumable(url, headers, source, chunk_size, on_progress)
        # 1. Open the session.
        start_headers = headers.merge("x-goog-resumable" => "start", "Content-Length" => "0")
        failures = 0
        session = nil
        loop do
          out = send_request("POST", url, start_headers)
          if out.exists?
            report(on_progress, source.size, source.size) if source.size
            return
          end
          if out.ok?
            session = out.headers.to_h["location"]
            if session.nil? || session.empty?
              raise UploadError.new("Resumable session start returned no Location header", status: out.status)
            end

            break
          end
          if out.retryable? && failures < MAX_RETRIES
            failures += 1
            @clock.sleep(backoff(failures))
            next
          end
          raise out.failure(0, "Resumable session start")
        end

        # 2. Send chunks.
        total = source.size # nil while a stream's length is unknown
        offset = 0
        acknowledged = 0
        failures = 0
        buf = String.new(encoding: Encoding::BINARY)
        buf_start = 0
        eof = false

        loop do
          body = nil
          body_stream = nil
          if source.seekable?
            finish = [offset + chunk_size, total].min
            body_stream = RangeReader.new(source, offset, finish) if finish > offset
          else
            if offset < buf_start
              raise UploadError.new("GCS asked to resend bytes a non-seekable stream no longer holds", offset: offset)
            end

            buf = buf.byteslice(offset - buf_start, buf.bytesize) || String.new(encoding: Encoding::BINARY)
            buf_start = offset
            # Hold one chunk plus one byte, so we know whether this chunk is the last one.
            while buf.bytesize < chunk_size + 1 && !eof
              data = source.read(chunk_size + 1 - buf.bytesize)
              if data.empty?
                eof = true
              else
                buf << data
              end
            end
            if eof
              length = buf_start + buf.bytesize
              if total && total != length
                raise UploadError.new("The stream ended after #{length} bytes; file_size_bytes said #{total}",
                                      offset: offset)
              end

              total = length
            end
            n = [chunk_size, buf.bytesize].min
            body = buf.byteslice(0, n)
            finish = offset + n
          end

          known = total.nil? ? "*" : total.to_s
          range = finish > offset ? "bytes #{offset}-#{finish - 1}/#{known}" : "bytes */#{known}"
          hdrs = { "Content-Range" => range, "Content-Length" => (finish - offset).to_s }
          out = send_request("PUT", session, hdrs, body: body, body_stream: body_stream)

          if out.resume_incomplete?
            offset = out.persisted
            if offset > acknowledged
              acknowledged = offset
              failures = 0
              report(on_progress, offset, total)
            end
            next
          end

          if !out.ok? && out.retryable?
            # Back off, then ask storage how much it has (DESIGN.md 9, step 4).
            loop do
              failures += 1
              raise out.failure(offset, "Upload") if failures > MAX_RETRIES

              @clock.sleep(backoff(failures))
              query = { "Content-Range" => "bytes */#{total.nil? ? '*' : total}", "Content-Length" => "0" }
              out = send_request("PUT", session, query)
              break if out.ok? || out.exists? || out.resume_incomplete?
              raise out.failure(offset, "Upload status query") unless out.retryable?
            end
            if out.resume_incomplete?
              offset = out.persisted
              if offset > acknowledged
                acknowledged = offset
                failures = 0
                report(on_progress, offset, total)
              end
              next
            end
          end

          if out.ok? || out.exists?
            total = [acknowledged, finish].max if total.nil? # finished by a status query before EOF
            report(on_progress, total, total) if total > acknowledged || total.zero?
            return
          end

          raise out.failure(offset, "Upload")
        end
      end

      def send_request(method, url, headers, body: nil, body_stream: nil)
        hdrs = headers.merge("User-Agent" => USER_AGENT)
        request = HTTPRequest.new(method: method, url: url, headers: hdrs, body: body, body_stream: body_stream,
                                  timeout: TIMEOUT)
        response = @transport.call(request)
        log(method, url, response.status)
        Outcome.new(status: response.status, headers: response.headers || {}, error: nil)
      rescue TransportError => e
        log(method, url, "error #{e.message}")
        Outcome.new(status: nil, headers: {}, error: e)
      end

      def backoff(attempt)
        [MAX_BACKOFF, INITIAL_BACKOFF * (2**(attempt - 1))].min * (1 - (JITTER * @clock.rand))
      end

      def report(on_progress, sent, total)
        on_progress&.call(sent, total)
      end

      def log(method, url, status)
        # The query string of a signed URL is a credential: never log it.
        @logger&.debug("upload #{method} #{url.split('?', 2).first} -> #{status}")
      end
    end
  end
end
