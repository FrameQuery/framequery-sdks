# frozen_string_literal: true

require "json"
require "time"

module FrameQuery
  # Base class of every error the SDK raises (the cross-language +FrameQueryError+).
  #
  #   FrameQuery::Error (FrameQuery::FrameQueryError)
  #   ├── APIError                   any failed API call; fallback for unknown codes/statuses
  #   │   ├── InvalidRequestError    400 / 413 / 415 / 422 (+param+ names the field)
  #   │   ├── AuthenticationError    401, or no API key configured (raised before any I/O)
  #   │   ├── InsufficientCreditsError 402
  #   │   ├── PermissionDeniedError  403
  #   │   ├── NotFoundError          404 NOT_FOUND
  #   │   ├── ResultsUnavailableError 404 RESULTS_UNAVAILABLE: stop polling
  #   │   ├── ConflictError          409 (JOB_NOT_CANCELLABLE, IDEMPOTENCY_IN_PROGRESS)
  #   │   ├── ResultsNotReadyError   409 RESULTS_NOT_READY: retry later
  #   │   ├── RateLimitError         429
  #   │   ├── InternalServerError    5xx
  #   │   └── APIConnectionError     no HTTP response
  #   │       └── APITimeoutError    the request timed out
  #   ├── JobFailedError             process(): failed or expired
  #   ├── JobCancelledError          process(): cancelled
  #   ├── WaitTimeoutError           jobs.wait / process deadline
  #   ├── UploadError                the cloud storage upload failed
  #   └── WebhookVerificationError   bad signature, headers or timestamp
  class Error < StandardError
  end

  FrameQueryError = Error

  # A failed API call. Also the fallback for unknown codes and statuses.
  class APIError < Error
    # @return [Integer, nil] HTTP status (nil for connection errors)
    attr_reader :status
    # @return [String, nil] stable error code, e.g. "RATE_LIMITED"
    attr_reader :code
    # @return [String, nil] documentation URL of the code
    attr_reader :doc_url
    # @return [String, nil] the request field that is wrong (a JSON path)
    attr_reader :param
    # @return [String, nil] body requestId, else the X-Request-Id header
    attr_reader :request_id
    # @return [Float, nil] Retry-After in seconds
    attr_reader :retry_after
    # @return [Hash, nil] the decoded JSON error body (extra fields such as maxUploadBytes)
    attr_reader :body
    # @return [Hash{String => String}] response headers, lower-case names
    attr_reader :headers

    def initialize(message = nil, status: nil, code: nil, doc_url: nil, param: nil, request_id: nil,
                   retry_after: nil, body: nil, headers: nil)
      super(message)
      @status = status
      @code = code
      @doc_url = doc_url
      @param = param
      @request_id = request_id
      @retry_after = retry_after
      @body = body
      @headers = headers || {}
    end

    def inspect
      "#<#{self.class.name}: #{message} status=#{status.inspect} code=#{code.inspect} " \
        "request_id=#{request_id.inspect}>"
    end
  end

  # 400 / 413 / 415 / 422: fix the request (+param+ names the field).
  class InvalidRequestError < APIError; end

  # 401, or no API key configured (raised locally before any network I/O).
  class AuthenticationError < APIError; end

  # 402: buy API credits or use a pay-as-you-go plan.
  class InsufficientCreditsError < APIError; end

  # 403: account suspended (or a scope the key lacks).
  class PermissionDeniedError < APIError; end

  # 404 NOT_FOUND: no such job (or track) for this key.
  class NotFoundError < APIError; end

  # 404 RESULTS_UNAVAILABLE: the stage's output will never exist. Stop polling.
  class ResultsUnavailableError < APIError
    attr_reader :reason, :state, :stage, :stage_status, :error_code, :track_index

    def initialize(message = nil, **kwargs)
      super
      b = body || {}
      @reason = Util.opt_str(b, "reason")
      @state = Util.opt_str(b, "state")
      @stage = Util.opt_str(b, "stage")
      @stage_status = Util.opt_str(b, "stageStatus")
      @error_code = Util.opt_str(b, "errorCode")
      @track_index = Util.opt_int(b, "trackIndex")
    end
  end

  # 409: JOB_NOT_CANCELLABLE or IDEMPOTENCY_IN_PROGRESS.
  class ConflictError < APIError; end

  # 409 RESULTS_NOT_READY: the stage may still complete. Retry after +retry_after+.
  class ResultsNotReadyError < APIError
    attr_reader :state, :stage, :stage_status

    def initialize(message = nil, **kwargs)
      super
      b = body || {}
      @state = Util.opt_str(b, "state")
      @stage = Util.opt_str(b, "stage")
      @stage_status = Util.opt_str(b, "stageStatus")
    end
  end

  # 429: RATE_LIMITED, TOO_MANY_ACTIVE_JOBS or THROTTLED (see +retry_after+).
  class RateLimitError < APIError; end

  # 5xx.
  class InternalServerError < APIError; end

  # No HTTP response: DNS, TCP, TLS or a reset connection.
  class APIConnectionError < APIError
    def initialize(message = "Connection error.", **kwargs)
      super
    end
  end

  # The request timed out.
  class APITimeoutError < APIConnectionError
    def initialize(message = "Request timed out.", **kwargs)
      super
    end
  end

  # process(): the job ended "failed" or "expired". Completed stages stay readable:
  # client.jobs.transcript(err.job.job_id) still works.
  class JobFailedError < Error
    attr_reader :job, :code, :stage

    def initialize(job)
      @job = job
      err = job.error
      @code = err ? err.code : (job.state == "expired" ? "EXPIRED" : nil)
      @stage = err&.stage
      detail = err && !err.message.empty? ? ": #{err.message}" : ""
      code = @code ? " (#{@code})" : ""
      super("Job #{job.job_id} #{job.state}#{code}#{detail}")
    end
  end

  # process(): the job was cancelled.
  class JobCancelledError < Error
    attr_reader :job

    def initialize(job)
      @job = job
      super("Job #{job.job_id} was cancelled")
    end
  end

  # jobs.wait / process reached the deadline. +job+ is the last Job seen.
  class WaitTimeoutError < Error
    attr_reader :job, :timeout

    def initialize(job, timeout = nil)
      @job = job
      @timeout = timeout
      after = timeout ? " after #{timeout} s" : ""
      state = job.state.to_s.empty? ? "unknown" : job.state
      super("Job #{job.job_id} still #{state}#{after}")
    end
  end

  # The direct upload to Google Cloud Storage failed.
  class UploadError < Error
    # @return [Integer, nil] the last HTTP status, nil when storage never answered
    attr_reader :status
    # @return [Integer] the byte offset the upload had reached
    attr_reader :offset

    def initialize(message, status: nil, offset: 0)
      super(message)
      @status = status
      @offset = offset
    end
  end

  # A webhook failed verification. +reason+ is one of "missing_header", "invalid_timestamp",
  # "timestamp_too_old", "timestamp_too_new", "invalid_secret", "invalid_signature",
  # "invalid_payload".
  class WebhookVerificationError < Error
    attr_reader :reason

    def initialize(message, reason:)
      super(message)
      @reason = reason
    end
  end

  # Response -> error mapping (DESIGN.md section 6.3).
  module Errors
    DOCS_URL = "https://framequery.com/docs/errors#"

    CODE_CLASSES = {
      "INVALID_REQUEST" => InvalidRequestError,
      "INVALID_URL" => InvalidRequestError,
      "URL_NOT_ALLOWED" => InvalidRequestError,
      "INVALID_CALLBACK_URL" => InvalidRequestError,
      "FILE_TOO_LARGE" => InvalidRequestError,
      "UNSUPPORTED_FORMAT" => InvalidRequestError,
      "IDEMPOTENCY_BODY_MISMATCH" => InvalidRequestError,
      "UNAUTHORIZED" => AuthenticationError,
      "INSUFFICIENT_CREDITS" => InsufficientCreditsError,
      "INSUFFICIENT_SCOPE" => PermissionDeniedError,
      "ACCOUNT_SUSPENDED" => PermissionDeniedError,
      "NOT_FOUND" => NotFoundError,
      "RESULTS_UNAVAILABLE" => ResultsUnavailableError,
      "JOB_NOT_CANCELLABLE" => ConflictError,
      "IDEMPOTENCY_IN_PROGRESS" => ConflictError,
      "RESULTS_NOT_READY" => ResultsNotReadyError,
      "RATE_LIMITED" => RateLimitError,
      "TOO_MANY_ACTIVE_JOBS" => RateLimitError,
      "THROTTLED" => RateLimitError,
      "INTERNAL_ERROR" => InternalServerError,
      "SERVICE_UNAVAILABLE" => InternalServerError
    }.freeze

    STATUS_CLASSES = {
      400 => InvalidRequestError,
      401 => AuthenticationError,
      402 => InsufficientCreditsError,
      403 => PermissionDeniedError,
      404 => NotFoundError,
      409 => ConflictError,
      413 => InvalidRequestError,
      415 => InvalidRequestError,
      422 => InvalidRequestError,
      429 => RateLimitError
    }.freeze

    module_function

    # The code decides first; the status decides when the code is missing or unknown.
    def class_for(status, code)
      return CODE_CLASSES[code] if code && CODE_CLASSES.key?(code)
      return STATUS_CLASSES[status] if STATUS_CLASSES.key?(status)
      return InternalServerError if status >= 500

      APIError
    end

    # Retry-After as seconds: delta-seconds (fractions allowed) or an HTTP date.
    def parse_retry_after(value, now: Time.now)
      return nil if value.nil?

      text = value.to_s.strip
      return nil if text.empty?

      if text.match?(/\A\d+(\.\d+)?\z/)
        text.to_f
      else
        begin
          [Time.httpdate(text) - now, 0.0].max
        rescue ArgumentError
          nil
        end
      end
    end

    # Builds the typed error for a non-2xx response. +headers+ has lower-case names.
    def from_response(status, headers, text, now: Time.now)
      text = text.to_s.dup.force_encoding(Encoding::UTF_8).scrub
      body = nil
      unless text.strip.empty?
        begin
          decoded = JSON.parse(text)
          body = decoded if decoded.is_a?(Hash)
        rescue JSON::ParserError
          body = nil
        end
      end
      if body
        message = Util.opt_str(body, "error")
        message = "HTTP #{status}" if message.nil? || message.empty?
        code = Util.opt_str(body, "code")
        doc_url = Util.opt_str(body, "docUrl")
        param = Util.opt_str(body, "param")
        request_id = Util.opt_str(body, "requestId")
      else
        snippet = text.strip[0, 200]
        message = snippet.empty? ? "HTTP #{status}" : "HTTP #{status}: #{snippet}"
        code = doc_url = param = request_id = nil
      end
      doc_url ||= "#{DOCS_URL}#{code}" if code && !code.empty?
      request_id ||= headers["x-request-id"]
      class_for(status, code).new(
        message, status: status, code: code, doc_url: doc_url, param: param, request_id: request_id,
                 retry_after: parse_retry_after(headers["retry-after"], now: now), body: body, headers: headers
      )
    end
  end
end
