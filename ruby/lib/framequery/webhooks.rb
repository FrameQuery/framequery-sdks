# frozen_string_literal: true

require "json"
require "openssl"

module FrameQuery
  # Standard Webhooks verification (DESIGN.md section 12). Needs no API key.
  #
  #   event = FrameQuery::Webhooks.unwrap(request.raw_post, request.headers, "whsec_...")
  #   handle(event.data.job_id) if event.type == "job.completed"
  #
  # Verify the raw request body: re-serialised JSON never matches the signature.
  module Webhooks
    DEFAULT_TOLERANCE = 300
    ENV_SECRET = "FRAMEQUERY_WEBHOOK_SECRET"

    module_function

    # Verifies a delivery; raises WebhookVerificationError when it is not genuine.
    #
    # +payload+ is the raw body; +headers+ any Hash-like of header names (case-insensitive; Rack
    # env keys such as HTTP_WEBHOOK_ID work too). A nil +secret+ reads FRAMEQUERY_WEBHOOK_SECRET.
    # +now+ (Unix seconds) fixes the clock for tests.
    def verify(payload, headers, secret = nil, tolerance: DEFAULT_TOLERANCE, now: nil)
      h = header_map(headers)
      msg_id = h["webhook-id"]
      timestamp = h["webhook-timestamp"]
      signature = h["webhook-signature"]
      if msg_id.nil? || timestamp.nil? || signature.nil?
        missing = { "webhook-id" => msg_id, "webhook-timestamp" => timestamp,
                    "webhook-signature" => signature }.select { |_, v| v.nil? }.keys
        raise WebhookVerificationError.new("Missing webhook header(s): #{missing.join(', ')}",
                                           reason: "missing_header")
      end

      ts_text = timestamp.b.strip
      unless ts_text.match?(/\A[0-9]+\z/)
        raise WebhookVerificationError.new("webhook-timestamp is not an integer Unix time.",
                                           reason: "invalid_timestamp")
      end

      ts = ts_text.to_i
      current = (now || Time.now).to_i
      if current - ts > tolerance
        raise WebhookVerificationError.new("The webhook timestamp is too old (possible replay).",
                                           reason: "timestamp_too_old")
      end
      if ts - current > tolerance
        raise WebhookVerificationError.new("The webhook timestamp is in the future.", reason: "timestamp_too_new")
      end

      key = secret_key(secret)
      signed = "#{msg_id}.#{ts_text}.".b + payload.to_s.b
      expected = [OpenSSL::HMAC.digest("SHA256", key, signed)].pack("m0")

      matched = false
      signature.split(/ /).each do |entry|
        version, value = entry.split(",", 2)
        next if value.nil? || version != "v1"

        matched = true if secure_compare(expected, value)
      end
      return nil if matched

      raise WebhookVerificationError.new("No webhook signature matches the payload.", reason: "invalid_signature")
    end

    # Verifies, then parses the delivery into a WebhookEvent whose +id+ is the webhook-id header
    # (stable across retries of one event: dedupe on it).
    def unwrap(payload, headers, secret = nil, tolerance: DEFAULT_TOLERANCE, now: nil)
      verify(payload, headers, secret, tolerance: tolerance, now: now)
      begin
        body = JSON.parse(payload.to_s.dup.force_encoding(Encoding::UTF_8))
      rescue JSON::ParserError
        raise WebhookVerificationError.new("The webhook body is not valid JSON.", reason: "invalid_payload")
      end
      unless body.is_a?(Hash)
        raise WebhookVerificationError.new("The webhook body is not a JSON object.", reason: "invalid_payload")
      end

      WebhookEvent.new(body, header_map(headers)["webhook-id"])
    end

    # Lower-case header names from a Hash, a Rack env (HTTP_WEBHOOK_ID) or anything with #each.
    def header_map(headers)
      out = {}
      pairs = headers.respond_to?(:each_pair) ? headers.each_pair : headers.each
      pairs.each do |key, value|
        value = value.first if value.is_a?(Array)
        next unless value.is_a?(String)

        name = key.to_s.downcase.tr("_", "-")
        name = name.delete_prefix("http-") if name.start_with?("http-webhook-")
        out[name] ||= value
      end
      out
    end

    # The key from +secret+ (nil reads FRAMEQUERY_WEBHOOK_SECRET; "" is invalid, as in Python).
    def secret_key(secret)
      secret = ENV.fetch(ENV_SECRET, nil) if secret.nil?
      if secret.nil? || secret.empty?
        raise WebhookVerificationError.new(
          "No webhook secret. Pass secret or set the #{ENV_SECRET} environment variable.", reason: "invalid_secret"
        )
      end

      raw = secret.start_with?("whsec_") ? secret.delete_prefix("whsec_") : secret
      begin
        key = raw.unpack1("m0")
      rescue ArgumentError
        raise WebhookVerificationError.new("The webhook secret is not valid base64.", reason: "invalid_secret")
      end
      raise WebhookVerificationError.new("The webhook secret is empty.", reason: "invalid_secret") if key.empty?

      key
    end

    # Constant-time string comparison (Rack::Utils.secure_compare style).
    def secure_compare(expected, given)
      a = expected.to_s.b
      b = given.to_s.b
      return false unless a.bytesize == b.bytesize

      if OpenSSL.respond_to?(:fixed_length_secure_compare)
        OpenSSL.fixed_length_secure_compare(a, b)
      else
        result = 0
        a.bytes.zip(b.bytes) { |x, y| result |= x ^ y }
        result.zero?
      end
    end
  end
end
