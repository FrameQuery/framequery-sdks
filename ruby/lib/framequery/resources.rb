# frozen_string_literal: true

module FrameQuery
  # The resources behind client.jobs, client.batches, client.pricing, client.formats,
  # client.quota and client.webhooks.
  module Resources
    AUDIO_FIELDS = {
      file_name: "fileName", url: "url", download_token: "downloadToken", sync_mode: "syncMode",
      offset_ms: "offsetMs", label: "label", per_channel_transcription: "perChannelTranscription",
      channels: "channels"
    }.freeze

    CLIP_FIELDS = {
      source_url: "sourceUrl", file_name: "fileName", download_token: "downloadToken", provider: "provider",
      metadata: "metadata"
    }.freeze

    TEXT_FORMATS = %w[srt vtt txt].freeze

    # Base of the resources.
    class Base
      def initialize(client)
        @client = client
      end

      private

      def spec(method, path, query: {}, body: nil, auth: true, idempotency_key: nil)
        Client::RequestSpec.new(method: method, path: path, query: query, body: body, auth: auth,
                                idempotency_key: idempotency_key)
      end

      def wire(params, names)
        out = {}
        hash = Util.param_hash(params)
        names.each do |ruby_name, wire_name|
          value = hash[ruby_name]
          next if value.nil?

          out[wire_name] = wire_name == "channels" ? Array(value) : value
        end
        out
      end

      def put(body, key, value)
        body[key] = value unless value.nil?
      end

      def audio_tracks_body(tracks, upload:)
        return nil if tracks.nil?

        tracks.map do |track|
          hash = Util.param_hash(track)
          if upload && hash[:file_name].nil? && !hash[:file].nil?
            hash = hash.merge(file_name: Uploads.default_file_name(hash[:file]))
          end
          wire(hash, AUDIO_FIELDS)
        end
      end

      def new_key(key)
        key.nil? || key.to_s.empty? ? SecureRandom.uuid : key.to_s
      end

      # +explicit+ unless it is nil or empty, as Python's `secret or client_secret`.
      def or_client_secret(explicit)
        explicit.nil? || explicit.to_s.empty? ? @client.webhook_secret : explicit
      end
    end

    # client.jobs: create, inspect, wait for, list and cancel jobs; read results.
    class Jobs < Base
      # Creates a job and uploads +file+ straight to Google Cloud Storage.
      #
      # +file+ is a path (String or Pathname), a seekable IO (File, StringIO, Tempfile), a
      # read-only IO or an Enumerable of String chunks. Files are never read whole; large ones use
      # a resumable session. Returns the Job (state awaiting_upload); processing starts once the
      # upload lands. A block, if given, receives upload progress (sent, total).
      def create(file, file_name: nil, file_size_bytes: nil, processing_mode: nil, callback_url: nil,
                 metadata: nil, audio_tracks: nil, idempotency_key: nil, on_upload_progress: nil,
                 chunk_size: nil, resumable_threshold: nil, &block)
        on_upload_progress ||= block
        source = Uploads.open_source(file, file_size_bytes)
        begin
          job = create_upload(
            file_name: file_name || Uploads.default_file_name(file), file_size_bytes: source.size,
            processing_mode: processing_mode, callback_url: callback_url, metadata: metadata,
            audio_tracks: audio_tracks, idempotency_key: idempotency_key
          )
          target = job.upload
          # No URL: a replayed create (same idempotency key) whose upload URLs expired.
          return expired_upload(job.job_id) if target.nil? || target.url.empty?

          upload_audio_tracks(target, audio_tracks) if audio_tracks
          @client.send(:uploader).upload(
            target.url, target.resumable_url, target.headers, source,
            chunk_size.nil? || chunk_size.zero? ? Uploads::DEFAULT_CHUNK_SIZE : Uploads.round_chunk_size(chunk_size),
            resumable_threshold || Uploads::DEFAULT_RESUMABLE_THRESHOLD, on_upload_progress
          )
        ensure
          source.close
        end
        job
      end

      # POST /jobs without uploading: +job.upload+ holds the signed targets (send every header in
      # +job.upload.headers+ verbatim).
      def create_upload(file_name:, file_size_bytes: nil, processing_mode: nil, callback_url: nil, metadata: nil,
                        audio_tracks: nil, idempotency_key: nil)
        body = { "fileName" => file_name }
        put(body, "fileSizeBytes", file_size_bytes)
        put(body, "processingMode", processing_mode)
        put(body, "callbackUrl", callback_url)
        put(body, "metadata", metadata&.to_h)
        put(body, "audioTracks", audio_tracks_body(audio_tracks, upload: true))
        data, request_id = @client.send(:data, spec("POST", "/jobs", body: body,
                                                                     idempotency_key: new_key(idempotency_key)))
        Job.new(data, request_id)
      end

      # POST /jobs/from-url: the server fetches the media (state queued).
      def create_from_url(url, file_name: nil, download_token: nil, provider: nil, processing_mode: nil,
                          callback_url: nil, metadata: nil, audio_tracks: nil, idempotency_key: nil)
        body = { "url" => url.to_s }
        put(body, "fileName", file_name)
        put(body, "downloadToken", download_token)
        put(body, "provider", provider)
        put(body, "processingMode", processing_mode)
        put(body, "callbackUrl", callback_url)
        put(body, "metadata", metadata&.to_h)
        put(body, "audioTracks", audio_tracks_body(audio_tracks, upload: false))
        data, request_id = @client.send(:data, spec("POST", "/jobs/from-url", body: body,
                                                                              idempotency_key: new_key(idempotency_key)))
        Job.new(data, request_id)
      end

      # GET /jobs/{id}. The default include "none" keeps polls small; "scenes,transcript" embeds
      # processedData (readable through job.to_h).
      def get(job_id, include: "none")
        include = "none" if include.nil? || include.to_s.empty?
        include = include.join(",") if include.is_a?(Array)
        data, request_id = @client.send(:data, spec("GET", "/jobs/#{Util.path_segment(job_id)}",
                                                    query: { "include" => include }))
        Job.new(data, request_id)
      end

      # GET /jobs: the first JobPage, newest first. Call auto_paging_each on it (or pass a block
      # here) to walk every job of every page.
      def list(state: nil, limit: nil, cursor: nil, &block)
        fetch = lambda do |next_cursor|
          query = { "state" => state, "limit" => limit, "cursor" => next_cursor }
          @client.send(:request_json, spec("GET", "/jobs", query: query))
        end
        page = JobPage.new(fetch.call(cursor), fetch)
        return page unless block

        page.auto_paging_each(&block)
      end

      # POST /jobs/{id}/cancel. Completed stages stay charged and readable.
      def cancel(job_id)
        data, request_id = @client.send(:data, spec("POST", "/jobs/#{Util.path_segment(job_id)}/cancel"))
        Job.new(data, request_id)
      end

      # Polls until the job is terminal and returns it (+timeout+ seconds, nil = no deadline).
      # Never raises for failed / cancelled / expired: branch on job.state. Raises
      # WaitTimeoutError (with the last Job) at the deadline. +on_progress+ (or a block) is called
      # after every poll.
      def wait(job_id, timeout: Client::DEFAULT_WAIT_TIMEOUT, poll_interval: nil, on_progress: nil, &block)
        on_progress ||= block
        clock = @client.send(:clock)
        deadline = timeout.nil? ? nil : clock.now + timeout
        sleeps = 0
        loop do
          job = get(job_id)
          on_progress&.call(job)
          return job if job.terminal?

          now = clock.now
          raise WaitTimeoutError.new(job, timeout) if deadline && now >= deadline

          interval = next_poll_interval(job, poll_interval, sleeps)
          interval = [interval, deadline - now].min if deadline
          sleeps += 1
          clock.sleep(interval)
        end
      end

      # The transcript as a Transcript, or as "srt" / "vtt" / "txt" text rendered by the server
      # (multi-track jobs need +track+ for text formats). Raises ResultsNotReadyError (try again
      # later) or ResultsUnavailableError (it will never exist; see +reason+).
      def transcript(job_id, format: nil, track: nil)
        format = format&.to_s
        unless format.nil? || format == "json" || TEXT_FORMATS.include?(format)
          raise ArgumentError, "format must be one of json, srt, vtt, txt (got #{format.inspect})"
        end

        text = TEXT_FORMATS.include?(format)
        query = { "format" => (text ? format : nil), "track" => track }
        request = spec("GET", "/jobs/#{Util.path_segment(job_id)}/transcript", query: query)
        if text
          @client.send(:request, request).body.to_s.dup.force_encoding(Encoding::UTF_8)
        else
          data, request_id = @client.send(:data, request)
          Transcript.new(data, request_id)
        end
      end

      # Detected scenes with captions (empty when the video has no cuts).
      def scenes(job_id)
        data, = @client.send(:data, spec("GET", "/jobs/#{Util.path_segment(job_id)}/scenes"))
        Util.obj_list(data, "scenes").map { |s| Scene.new(s) }
      end

      private

      def expired_upload(job_id)
        job = get(job_id)
        return job unless %w[awaiting_upload expired].include?(job.state)

        raise UploadError, "The upload URLs of job #{job_id} have expired. " \
                           "Create a new job with a new idempotency key."
      end

      def next_poll_interval(job, poll_interval, sleeps)
        return [0.0, poll_interval.to_f].max unless poll_interval.nil?

        eta = job.estimated_completion_time_seconds
        return (eta / 3.0).clamp(Client::POLL_MIN, Client::POLL_MAX) if eta&.positive?

        [Client::POLL_MAX, Client::POLL_INITIAL * (Client::POLL_GROWTH**sleeps)].min.to_f
      end

      def upload_audio_tracks(target, audio_tracks)
        urls = target.audio_track_upload_urls.to_h { |u| [u.index, u.upload_url] }
        audio_tracks.each_with_index do |track, index|
          file = Util.param_hash(track)[:file]
          next if file.nil?

          url = urls[index]
          raise UploadError, "The create response carried no upload URL for audio track #{index}." if url.nil?

          source = Uploads.open_source(file)
          begin
            @client.send(:uploader).upload_single(url, target.audio_upload_headers, source)
          ensure
            source.close
          end
        end
      end
    end

    # client.batches: up to 100 URL clips in one request (independent mode: at most the
    # account's active-job limit).
    class Batches < Base
      # POST /jobs/batch. +clips+ are Hashes (or BatchClip) with source_url:, file_name:,
      # download_token:, provider:, metadata:. mode: "continuous" joins them into one job.
      def create(clips, mode: "independent", processing_mode: nil, callback_url: nil, metadata: nil,
                 idempotency_key: nil)
        body = { "clips" => clips.map { |clip| wire(clip, CLIP_FIELDS) }, "mode" => mode }
        put(body, "processingMode", processing_mode)
        put(body, "callbackUrl", callback_url)
        put(body, "metadata", metadata&.to_h)
        data, request_id = @client.send(:data, spec("POST", "/jobs/batch", body: body,
                                                                           idempotency_key: new_key(idempotency_key)))
        Batch.new(data, request_id)
      end
    end

    # client.pricing (no API key needed; none is sent).
    class Pricing < Base
      # The live price table (US cents per footage-hour).
      def get
        data, request_id = @client.send(:data, spec("GET", "/pricing", auth: false))
        FrameQuery::Pricing.new(data, request_id)
      end

      # The exact charge for one job, computed by the billing code itself.
      def estimate(duration_seconds, processing_mode: nil, tier: nil, audio_tracks: nil, prior_usage_seconds: nil)
        query = {
          "durationSeconds" => duration_seconds, "mode" => processing_mode, "tier" => tier,
          "audioTracks" => audio_tracks, "priorUsageSeconds" => prior_usage_seconds
        }
        data, request_id = @client.send(:data, spec("GET", "/pricing/estimate", query: query, auth: false))
        PriceEstimate.new(data, request_id)
      end
    end

    # client.formats (no API key needed; none is sent).
    class Formats < Base
      # Accepted formats and size limits.
      def list
        data, request_id = @client.send(:data, spec("GET", "/formats", auth: false))
        FrameQuery::Formats.new(data, request_id)
      end
    end

    # client.quota: credits and usage.
    class Quota < Base
      def get
        data, request_id = @client.send(:data, spec("GET", "/quota"))
        FrameQuery::Quota.new(data, request_id)
      end
    end

    # client.webhooks: verify deliveries with the client's webhook secret; read the delivery log.
    class Webhooks < Base
      # FrameQuery::Webhooks.verify with this client's webhook secret (or +secret+).
      def verify(payload, headers, secret = nil, tolerance: FrameQuery::Webhooks::DEFAULT_TOLERANCE, now: nil)
        FrameQuery::Webhooks.verify(payload, headers, or_client_secret(secret), tolerance: tolerance, now: now)
      end

      # FrameQuery::Webhooks.unwrap with this client's webhook secret (or +secret+).
      def unwrap(payload, headers, secret = nil, tolerance: FrameQuery::Webhooks::DEFAULT_TOLERANCE, now: nil)
        FrameQuery::Webhooks.unwrap(payload, headers, or_client_secret(secret), tolerance: tolerance, now: now)
      end

      # The last 100 deliveries, newest first.
      def list_deliveries(job_id: nil)
        payload = @client.send(:request_json, spec("GET", "/webhooks/deliveries", query: { "jobId" => job_id }))
        Util.obj_list(payload, "data").map { |d| WebhookDelivery.new(d) }
      end

      # Sends a signed webhook.test event to +url+ and reports the attempt.
      def send_test(url)
        data, request_id = @client.send(:data, spec("POST", "/webhooks/test", body: { "url" => url }))
        WebhookTestResult.new(data, request_id)
      end
    end
  end
end
