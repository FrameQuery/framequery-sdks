# frozen_string_literal: true

require "json"
require "securerandom"
require "uri"

module FrameQuery
  # FrameQuery API client.
  #
  #   client = FrameQuery::Client.new # reads FRAMEQUERY_API_KEY
  #   result = client.process("interview.mp4")
  #   puts result.transcript&.text
  #
  # The key is optional at construction: the keyless endpoints (pricing, formats) and webhook
  # verification work without one; the first call that needs it raises AuthenticationError before
  # any network I/O.
  class Client
    DEFAULT_BASE_URL = "https://api.framequery.com/v1/api"
    DEFAULT_TIMEOUT = 60
    DEFAULT_MAX_RETRIES = 3
    DEFAULT_WAIT_TIMEOUT = 7200

    # Retry policy (DESIGN.md section 7).
    INITIAL_BACKOFF = 0.5
    MAX_BACKOFF = 8.0
    BACKOFF_JITTER = 0.25
    MAX_RETRY_AFTER = 60.0

    # Polling policy (DESIGN.md section 8).
    POLL_INITIAL = 2.0
    POLL_GROWTH = 1.5
    POLL_MIN = 2.0
    POLL_MAX = 30.0

    # One API call.
    RequestSpec = Struct.new(:method, :path, :query, :body, :auth, :idempotency_key, keyword_init: true) do
      # GET, or a POST that carries an idempotency key (DESIGN.md 7.1).
      def retry_safe?
        method == "GET" || !idempotency_key.nil?
      end
    end

    attr_reader :base_url, :max_retries, :timeout, :webhook_secret, :jobs, :batches, :pricing, :formats,
                :quota, :webhooks

    # @param api_key [String, nil] default: FRAMEQUERY_API_KEY
    # @param base_url [String, nil] default: FRAMEQUERY_BASE_URL, else production
    # @param webhook_secret [String, nil] default: FRAMEQUERY_WEBHOOK_SECRET
    # @param timeout [Numeric] seconds per API request (uploads: 10 minutes per request)
    # @param max_retries [Integer] retries per call (0 disables)
    # @param default_headers [Hash] extra headers for API requests (never sent to storage)
    # @param logger [#debug, #info, nil] request log (default: FRAMEQUERY_LOG=debug|info|warn to stderr)
    # @param transport [#call, nil] advanced: an object that sends a FrameQuery::HTTPRequest and
    #   returns a FrameQuery::HTTPResponse (default: Net::HTTP)
    # @param clock [Object, nil] advanced: monotonic time, sleep and jitter (used by the tests)
    def initialize(api_key: nil, base_url: nil, webhook_secret: nil, timeout: DEFAULT_TIMEOUT,
                   max_retries: DEFAULT_MAX_RETRIES, default_headers: nil, logger: nil, transport: nil, clock: nil)
      @api_key = present(api_key) || present(ENV.fetch("FRAMEQUERY_API_KEY", nil))
      @base_url = (present(base_url) || present(ENV.fetch("FRAMEQUERY_BASE_URL", nil)) || DEFAULT_BASE_URL).chomp("/")
      @webhook_secret = present(webhook_secret) || present(ENV.fetch("FRAMEQUERY_WEBHOOK_SECRET", nil))
      @timeout = timeout
      @max_retries = [max_retries.to_i, 0].max
      @default_headers = (default_headers || {}).to_h { |k, v| [k.to_s, v.to_s] }
      @logger = logger || StderrLogger.from_env
      @transport = transport || NetHTTPTransport.new
      @clock = clock || SystemClock.new
      @uploader = Uploads::Uploader.new(@transport, @clock, @logger)
      @jobs = Resources::Jobs.new(self)
      @batches = Resources::Batches.new(self)
      @pricing = Resources::Pricing.new(self)
      @formats = Resources::Formats.new(self)
      @quota = Resources::Quota.new(self)
      @webhooks = Resources::Webhooks.new(self)
    end

    def inspect
      "#<FrameQuery::Client base_url=#{@base_url.inspect} api_key=#{@api_key ? '[redacted]' : 'nil'}>"
    end

    # Creates a job (an http(s) URL is fetched by the server; anything else is uploaded), waits for
    # it and fetches its results. Raises JobFailedError (failed / expired), JobCancelledError or
    # WaitTimeoutError. A stage that did not run gives nil. A block receives every polled Job.
    def process(source, processing_mode: nil, callback_url: nil, metadata: nil, audio_tracks: nil,
                idempotency_key: nil, file_name: nil, file_size_bytes: nil, download_token: nil, provider: nil,
                timeout: DEFAULT_WAIT_TIMEOUT, poll_interval: nil, on_progress: nil, on_upload_progress: nil,
                chunk_size: nil, resumable_threshold: nil, &block)
      common = { processing_mode: processing_mode, callback_url: callback_url, metadata: metadata,
                 audio_tracks: audio_tracks, idempotency_key: idempotency_key, file_name: file_name }
      job =
        if url?(source)
          @jobs.create_from_url(source.to_s, download_token: download_token, provider: provider, **common)
        else
          @jobs.create(source, file_size_bytes: file_size_bytes, on_upload_progress: on_upload_progress,
                               chunk_size: chunk_size, resumable_threshold: resumable_threshold, **common)
        end
      job = @jobs.wait(job.job_id, timeout: timeout, poll_interval: poll_interval, on_progress: on_progress || block)
      raise JobCancelledError, job if job.state == "cancelled"
      raise JobFailedError, job unless job.state == "completed"

      transcript = job.stages.transcript.status == "completed" ? @jobs.transcript(job.job_id) : nil
      scenes = job.stages.vision.status == "completed" ? @jobs.scenes(job.job_id) : nil
      ProcessResult.new(job: job, transcript: transcript, scenes: scenes)
    end

    private

    attr_reader :clock, :uploader

    def present(value)
      value.nil? || value.to_s.empty? ? nil : value.to_s
    end

    def url?(source)
      return true if source.is_a?(URI::HTTP)

      source.is_a?(String) && source[0, 8].to_s.downcase.start_with?("http://", "https://")
    end

    def headers_for(spec)
      headers = { "Accept" => "application/json", "User-Agent" => USER_AGENT }
      @default_headers.each do |name, value|
        if !spec.auth && %w[authorization x-api-key].include?(name.downcase)
          next # Keyless discovery: never send a key, even one set through default_headers.
        end

        headers.delete_if { |k, _| k.casecmp?(name) }
        headers[name] = value
      end
      if spec.auth
        if @api_key.nil?
          raise AuthenticationError,
                "No API key provided. Pass api_key: or set the FRAMEQUERY_API_KEY environment variable."
        end

        headers.delete_if { |k, _| k.casecmp?("authorization") }
        headers["Authorization"] = "Bearer #{@api_key}"
      end
      headers["Idempotency-Key"] = spec.idempotency_key if spec.idempotency_key
      headers["Content-Type"] = "application/json" if spec.body
      headers
    end

    def url_for(spec)
      query = (spec.query || {}).reject { |_, v| v.nil? }.map do |k, v|
        value = v == true || v == false ? v.to_s : Util.format_number(v)
        [k, value]
      end
      url = @base_url + spec.path
      query.empty? ? url : "#{url}?#{URI.encode_www_form(query)}"
    end

    # Runs +spec+ with retries (DESIGN.md section 7) and returns the successful HTTPResponse.
    def request(spec)
      headers = headers_for(spec) # raises AuthenticationError before any I/O
      url = url_for(spec)
      body = nil
      if spec.body
        payload = spec.body.dup
        payload["idempotencyKey"] = spec.idempotency_key if spec.idempotency_key
        body = JSON.generate(payload)
      end
      attempt = 0
      loop do
        attempt += 1
        error = nil
        begin
          response = @transport.call(HTTPRequest.new(method: spec.method, url: url, headers: headers, body: body,
                                                     timeout: @timeout))
        rescue TransportError => e
          log_request(spec, attempt, nil, nil)
          error = e.timeout ? APITimeoutError.new : APIConnectionError.new("Connection error: #{e.message}")
        end
        unless error
          headers_in = response.headers || {}
          log_request(spec, attempt, response.status, headers_in["x-request-id"])
          return response if (200..299).cover?(response.status)

          error = Errors.from_response(response.status, headers_in, response.body, now: @clock.time)
        end
        delay = retry_delay(spec, error, attempt)
        raise error if delay.nil?

        log_retry(spec, error, attempt, delay)
        @clock.sleep(delay)
      end
    end

    # Seconds to wait before retrying after +error+ on +attempt+ (1-based), or nil to raise it.
    def retry_delay(spec, error, attempt)
      return nil if attempt > @max_retries

      status = error.status
      retryable =
        if error.is_a?(APIConnectionError)
          spec.retry_safe?
        elsif [429, 503].include?(status)
          true
        elsif status == 409 && error.code == "IDEMPOTENCY_IN_PROGRESS"
          !spec.idempotency_key.nil?
        elsif [408, 500, 502, 504].include?(status)
          spec.retry_safe?
        else
          false
        end
      return nil unless retryable

      unless error.retry_after.nil?
        return nil if error.retry_after > MAX_RETRY_AFTER

        return error.retry_after
      end
      backoff(attempt)
    end

    # min(8, 0.5 * 2^(n-1)) * (1 - 0.25 * r) seconds before retry +attempt+ (1-based).
    def backoff(attempt)
      [MAX_BACKOFF, INITIAL_BACKOFF * (2**(attempt - 1))].min * (1 - (BACKOFF_JITTER * @clock.rand))
    end

    def parse_json(response)
      text = response.body.to_s.dup.force_encoding(Encoding::UTF_8).scrub
      payload = JSON.parse(text)
      raise APIError.new("Expected a JSON object response.", status: response.status) unless payload.is_a?(Hash)

      payload
    rescue JSON::ParserError
      raise APIError.new("Expected a JSON response, got: #{text.strip[0, 200].inspect}", status: response.status,
                                                                                         headers: response.headers)
    end

    # The decoded JSON object of a successful call.
    def request_json(spec)
      parse_json(request(spec))
    end

    # {"data": {...}, "requestId": "..."} -> [data, request_id].
    def data(spec)
      response = request(spec)
      payload = parse_json(response)
      request_id = Util.opt_str(payload, "requestId") || (response.headers || {})["x-request-id"]
      [Util.obj(payload, "data"), request_id]
    end

    def log_request(spec, attempt, status, request_id)
      @logger&.debug("#{spec.method} #{spec.path} -> #{status || 'no response'} (attempt #{attempt}, " \
                     "requestId=#{request_id})")
    end

    def log_retry(spec, error, attempt, delay)
      @logger&.info("#{spec.method} #{spec.path} failed (#{error.status || 'connection error'}" \
                    "#{error.code ? " #{error.code}" : ''}); retrying in #{format('%.2f', delay)} s " \
                    "(attempt #{attempt + 1})")
    end
  end
end
