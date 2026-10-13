# frozen_string_literal: true

require_relative "test_helper"
require "socket"

# End to end over real sockets: what Net::HTTP actually puts on the wire to the API and storage.
class EndToEndTest < Minitest::Test
  Seen = Struct.new(:method, :path, :headers, :body, keyword_init: true) do
    def all(name)
      headers.select { |n, _| n == name }.map(&:last)
    end

    def one(name)
      values = all(name)
      raise "#{method} #{path} sent #{name} #{values.size} times" if values.size > 1

      values.first
    end
  end

  def read_request(sock)
    request_line = sock.gets("\r\n")
    method, path = request_line.split(" ")
    headers = []
    while (line = sock.gets("\r\n")) && line != "\r\n"
      name, value = line.chomp("\r\n").split(":", 2)
      headers << [name.downcase, value.to_s.strip]
    end
    seen = Seen.new(method: method, path: path, headers: headers, body: String.new(encoding: Encoding::BINARY))
    length = seen.one("content-length")
    if length
      seen.body = sock.read(length.to_i).to_s.b
    elsif seen.one("transfer-encoding").to_s.downcase == "chunked"
      loop do
        size = sock.gets("\r\n").to_i(16)
        data = sock.read(size).to_s
        sock.read(2)
        break if size.zero?

        seen.body << data.b
      end
    end
    seen
  end

  def respond(sock, status, headers = {}, body = "")
    out = +"HTTP/1.1 #{status} X\r\nContent-Length: #{body.bytesize}\r\nConnection: close\r\n"
    headers.each { |name, value| out << "#{name}: #{value}\r\n" }
    out << "\r\n" << body
    sock.write(out)
  end

  # Serves requests with +handler+ (seen, base) -> [status, headers, body] until the test ends.
  def with_server(handler)
    server = TCPServer.new("127.0.0.1", 0)
    base = "http://127.0.0.1:#{server.addr[1]}"
    seen = Queue.new
    thread = Thread.new do
      Thread.current.report_on_exception = false
      loop do
        sock = server.accept
        begin
          request = read_request(sock)
          seen << request
          status, headers, body = handler.call(request, base)
          respond(sock, status, headers, body)
        ensure
          sock.close
        end
      end
    end
    yield base
    Array.new(seen.size) { seen.pop }
  ensure
    server&.close
    thread&.kill
  end

  def create_body(base, resumable: true)
    data = {
      "jobId" => "j1", "state" => "awaiting_upload", "status" => "PENDING_UPLOAD",
      "uploadUrl" => "#{base}/put?X-Goog-Signature=a",
      "uploadHeaders" => { "Content-Type" => "application/octet-stream", "x-goog-if-generation-match" => "0",
                           "x-goog-content-length-range" => "0,21474836480" }
    }
    data["resumableUploadUrl"] = "#{base}/start?X-Goog-Signature=b" if resumable
    JSON.generate({ "data" => data, "requestId" => "req_1" })
  end

  def test_resumable_upload_sends_exactly_the_signed_headers
    data = (0...300_000).map { |i| i % 251 }.pack("C*")
    handler = lambda do |request, base|
      if request.method == "POST" && request.path == "/v1/api/jobs"
        [200, { "Content-Type" => "application/json" }, create_body(base)]
      elsif request.method == "POST"
        [201, { "Location" => "#{base}/session" }, ""]
      elsif request.one("content-range") == "bytes 0-262143/300000"
        [308, { "Range" => "bytes=0-262143" }, ""]
      else
        [200, {}, ""]
      end
    end
    seen = with_server(handler) do |base|
      client = FrameQuery::Client.new(api_key: "fq_secret", base_url: "#{base}/v1/api",
                                      default_headers: { "X-Trace" => "t" })
      client.jobs.create(StringIO.new(data), file_name: "clip.mp4", resumable_threshold: 1024, chunk_size: 1)
    end

    assert_equal 4, seen.size, seen.map { |s| [s.method, s.path] }.inspect
    create, start, chunk1, chunk2 = seen
    assert_equal "Bearer fq_secret", create.one("authorization")
    assert_equal "t", create.one("x-trace")
    refute_nil create.one("idempotency-key")
    assert_equal "application/json", create.one("content-type")

    assert_equal "POST", start.method
    assert_equal "start", start.one("x-goog-resumable")
    assert_equal "0", start.one("x-goog-if-generation-match")
    assert_equal "application/octet-stream", start.one("content-type")
    assert_equal "0", start.one("content-length")

    assert_equal "bytes 0-262143/300000", chunk1.one("content-range")
    assert_equal "262144", chunk1.one("content-length")
    assert_equal data.byteslice(0, 262_144), chunk1.body
    assert_equal "bytes 262144-299999/300000", chunk2.one("content-range")
    assert_equal data.byteslice(262_144, data.bytesize), chunk2.body

    seen.drop(1).each_with_index do |request, i|
      %w[authorization x-api-key idempotency-key x-trace cookie].each do |name|
        assert_nil request.one(name), "storage request #{i + 1} carried #{name}"
      end
      assert request.one("user-agent").start_with?("framequery-ruby/"), request.one("user-agent")
    end
    [chunk1, chunk2].each do |chunk|
      assert_nil chunk.one("content-type"), "Net::HTTP must not invent a Content-Type for chunks"
      assert_nil chunk.one("x-goog-if-generation-match")
    end
  end

  def test_small_file_is_one_put_and_412_completes_it
    handler = lambda do |request, base|
      if request.method == "POST"
        [200, {}, create_body(base, resumable: false)]
      else
        [412, {}, ""] # the object already exists: a retried or replayed upload completes
      end
    end
    Dir.mktmpdir do |dir|
      path = File.join(dir, "clip.mp4")
      File.binwrite(path, "\x09".b * 5000)
      seen = with_server(handler) do |base|
        FrameQuery::Client.new(api_key: "fq_secret", base_url: "#{base}/v1/api").jobs.create(path)
      end
      assert_equal 2, seen.size
      put = seen[1]
      assert_equal "PUT", put.method
      assert_equal "/put?X-Goog-Signature=a", put.path
      assert_equal "5000", put.one("content-length")
      assert_equal "application/octet-stream", put.one("content-type")
      assert_equal "\x09".b * 5000, put.body
      assert_nil put.one("authorization")
    end
  end
end
