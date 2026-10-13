# frozen_string_literal: true

module FrameQuery
  KNOWN_STATES = %w[queued awaiting_upload processing completed failed cancelled expired].freeze
  TERMINAL_STATES = %w[completed failed cancelled expired].freeze

  # Base of every response model. Attributes are the wire names in snake_case (+jobId+ ->
  # +job_id+); +to_h+ returns the decoded JSON unchanged, so fields newer than this SDK stay
  # readable.
  class Model
    def initialize(raw)
      @raw = raw.is_a?(Hash) ? raw : {}
    end

    # @return [Hash] the decoded JSON object this model was parsed from
    def to_h
      @raw
    end

    # Reads a raw wire field, e.g. +job["statusHistory"]+.
    def [](key)
      @raw[key.to_s]
    end

    def inspect
      fields = instance_variables.reject { |v| v == :@raw }.map { |v| "#{v.to_s.delete('@')}=#{instance_variable_get(v).inspect}" }
      "#<#{self.class.name} #{fields.join(' ')}>"
    end

    alias to_s inspect

    def ==(other)
      other.class == self.class && other.to_h == to_h
    end
  end

  # A job or stage failure (data on the Job, not an exception).
  class JobError < Model
    attr_reader :code, :message, :stage

    def initialize(raw)
      super
      @code = Util.str(@raw, "code")
      @message = Util.str(@raw, "message")
      @stage = Util.opt_str(@raw, "stage")
    end
  end

  # One pipeline stage. +status+ is pending/running/completed/failed/skipped, or "" when the
  # server did not report the stage.
  class Stage < Model
    attr_reader :status, :started_at, :completed_at, :error

    def initialize(raw)
      super
      @status = Util.str(@raw, "status")
      @started_at = Util.opt_str(@raw, "startedAt")
      @completed_at = Util.opt_str(@raw, "completedAt")
      err = Util.opt_obj(@raw, "error")
      @error = err ? JobError.new(err) : nil
    end
  end

  # Per-stage status. A missing stage is a Stage with status "", never nil.
  class Stages < Model
    attr_reader :ingest, :vision, :transcript

    def initialize(raw)
      super
      @ingest = Stage.new(Util.obj(@raw, "ingest"))
      @vision = Stage.new(Util.obj(@raw, "vision"))
      @transcript = Stage.new(Util.obj(@raw, "transcript"))
    end
  end

  # The detected format. +tier+ is "standard" or "raw" (camera RAW pricing).
  class JobFormat < Model
    attr_reader :tier, :container, :extension

    def initialize(raw)
      super
      @tier = Util.str(@raw, "tier")
      @container = Util.opt_str(@raw, "container")
      @extension = Util.opt_str(@raw, "extension")
    end
  end

  # Amounts in US cents. Only completed stages are charged.
  class Billing < Model
    attr_reader :tier, :currency, :billable_seconds, :estimated_cents, :charged_cents

    def initialize(raw)
      super
      @tier = Util.str(@raw, "tier")
      @currency = Util.str(@raw, "currency")
      @billable_seconds = Util.opt_int(@raw, "billableSeconds")
      @estimated_cents = Util.opt_int(@raw, "estimatedCents")
      @charged_cents = Util.opt_int(@raw, "chargedCents")
    end
  end

  # The signed upload URL of one extra audio track.
  class AudioTrackUploadUrl < Model
    attr_reader :index, :upload_url

    def initialize(raw)
      super
      @index = Util.int(@raw, "index")
      @upload_url = Util.str(@raw, "uploadUrl")
    end
  end

  # Signed Google Cloud Storage targets returned by POST /jobs (valid for one hour). Every header
  # in +headers+ is part of the signature and must be sent verbatim.
  class UploadTarget < Model
    attr_reader :url, :headers, :resumable_url, :expires_in_seconds, :max_upload_bytes,
                :audio_upload_url, :audio_track_upload_urls, :audio_upload_headers

    def initialize(raw)
      super
      @url = Util.str(@raw, "uploadUrl")
      @http_method = Util.str(@raw, "uploadMethod", "PUT")
      @headers = Util.str_map(@raw, "uploadHeaders")
      @resumable_url = Util.opt_str(@raw, "resumableUploadUrl")
      @expires_in_seconds = Util.int(@raw, "expiresInSeconds")
      @max_upload_bytes = Util.int(@raw, "maxUploadBytes")
      @audio_upload_url = Util.opt_str(@raw, "audioUploadUrl")
      @audio_track_upload_urls = Util.obj_list(@raw, "audioTrackUploadUrls").map { |u| AudioTrackUploadUrl.new(u) }
      @audio_upload_headers = Util.str_map(@raw, "audioUploadHeaders")
    end

    # The upload method ("PUT"). With an argument this is Object#method.
    def method(*args)
      args.empty? ? @http_method : super
    end
  end

  # A processing job. Branch on +state+; +status+ is the legacy pipeline string.
  #
  # +state+ is one of queued, awaiting_upload, processing, completed, failed, cancelled, expired
  # (unknown future values are kept verbatim; a missing state is "").
  class Job < Model
    attr_reader :job_id, :state, :status, :processing_mode, :format, :stages, :error, :metadata,
                :links, :original_filename, :source, :duration_seconds, :batch_id, :created_at,
                :updated_at, :completed_at, :billing, :estimated_completion_time_seconds,
                :audio_track_count, :audio_tracks_completed, :audio_track_names, :clip_count,
                :continuous_shoot, :upload, :request_id

    def initialize(raw, request_id = nil)
      super(raw)
      r = @raw
      @job_id = Util.str(r, "jobId")
      state = Util.str(r, "state")
      @state = state == "uploading" ? "awaiting_upload" : state
      @status = Util.str(r, "status")
      @processing_mode = Util.str(r, "processingMode")
      @format = JobFormat.new(Util.obj(r, "format"))
      @stages = Stages.new(Util.obj(r, "stages"))
      err = Util.opt_obj(r, "error")
      @error = err ? JobError.new(err) : nil
      @metadata = Util.str_map(r, "metadata")
      @links = Util.str_map(r, "links")
      @original_filename = Util.opt_str(r, "originalFilename")
      @source = Util.opt_str(r, "source")
      @duration_seconds = Util.opt_float(r, "durationSeconds")
      @batch_id = Util.opt_str(r, "batchId")
      @created_at = Util.opt_str(r, "createdAt")
      @updated_at = Util.opt_str(r, "updatedAt")
      @completed_at = Util.opt_str(r, "completedAt")
      billing = Util.opt_obj(r, "billing")
      @billing = billing ? Billing.new(billing) : nil
      @estimated_completion_time_seconds = Util.opt_int(r, "estimatedCompletionTimeSeconds")
      @audio_track_count = Util.opt_int(r, "audioTrackCount")
      @audio_tracks_completed = Util.opt_int(r, "audioTracksCompleted")
      @audio_track_names = Util.str_list(r, "audioTrackNames")
      @clip_count = Util.opt_int(r, "clipCount")
      @continuous_shoot = Util.opt_bool(r, "continuousShoot")
      @upload = r["uploadUrl"].is_a?(String) ? UploadTarget.new(r) : nil
      @request_id = request_id
    end

    # true when the state is completed, failed, cancelled or expired.
    def terminal?
      TERMINAL_STATES.include?(state)
    end

    # true when the state is completed.
    def complete?
      state == "completed"
    end

    alias is_terminal terminal?
    alias is_complete complete?
  end

  # A POST /jobs/batch item: the Job plus the clip +index+. A clip whose job could not be created
  # has job_id "", state "failed" and error.code "INTERNAL_ERROR".
  class BatchJob < Job
    attr_reader :index

    def initialize(raw, request_id = nil)
      super
      @index = Util.int(@raw, "index")
    end
  end

  # The result of POST /jobs/batch.
  class Batch < Model
    attr_reader :batch_id, :mode, :jobs, :request_id

    def initialize(raw, request_id = nil)
      super(raw)
      @batch_id = Util.str(@raw, "batchId")
      @mode = Util.str(@raw, "mode")
      @jobs = Util.obj_list(@raw, "jobs").map { |j| BatchJob.new(j) }
      @request_id = request_id
    end
  end

  # A detected scene. Times are seconds (Float).
  class Scene < Model
    attr_reader :index, :start_time, :end_time, :description, :objects, :color_palette,
                :shot_type, :shot_angle

    def initialize(raw)
      super
      @index = Util.int(@raw, "index")
      start = Util.opt_float(@raw, "startTime")
      finish = Util.opt_float(@raw, "endTime")
      @start_time = start.nil? ? Util.float(@raw, "startTs") : start
      @end_time = finish.nil? ? Util.float(@raw, "endTs") : finish
      @description = Util.opt_str(@raw, "description")
      @objects = Util.str_list(@raw, "objects")
      @color_palette = Util.str_list(@raw, "colorPalette")
      @shot_type = Util.opt_str(@raw, "shotType")
      @shot_angle = Util.opt_str(@raw, "shotAngle")
    end
  end

  # One transcript segment. Times are seconds; +speaker+ is an entry of +speakers+, or nil when
  # diarization did not attribute the segment.
  class TranscriptSegment < Model
    attr_reader :start_time, :end_time, :text, :speaker

    def initialize(raw)
      super
      @start_time = Util.float(@raw, "startTime")
      @end_time = Util.float(@raw, "endTime")
      @text = Util.str(@raw, "text")
      @speaker =
        if @raw.key?("speaker")
          Util.opt_str(@raw, "speaker")
        else
          tag = Util.opt_int(@raw, "speakerTag")
          tag.nil? ? nil : "Speaker #{tag}"
        end
    end

    # Segments plus the text, which falls back to the segment texts joined by single spaces.
    def self.segments_and_text(raw)
      segments = Util.obj_list(raw, "segments").map { |s| new(s) }
      text = Util.opt_str(raw, "text")
      [segments, text.nil? ? segments.map(&:text).join(" ") : text]
    end
  end

  # One audio track of a multi-track job.
  class TranscriptTrack < Model
    attr_reader :track_index, :track_name, :status, :language, :speakers, :text, :segments, :error_code

    def initialize(raw)
      super
      @segments, @text = TranscriptSegment.segments_and_text(@raw)
      @track_index = Util.int(@raw, "trackIndex")
      @track_name = Util.opt_str(@raw, "trackName")
      @status = Util.opt_str(@raw, "status")
      @language = Util.opt_str(@raw, "language")
      @speakers = Util.str_list(@raw, "speakers")
      @error_code = Util.opt_str(@raw, "errorCode")
    end
  end

  # GET /jobs/{id}/transcript. Multi-track jobs requested without a track fill +tracks+.
  class Transcript < Model
    attr_reader :job_id, :language, :speakers, :text, :segments, :tracks, :track_index, :track_name,
                :request_id

    def initialize(raw, request_id = nil)
      super(raw)
      @segments, @text = TranscriptSegment.segments_and_text(@raw)
      @job_id = Util.str(@raw, "jobId")
      @language = Util.str(@raw, "language")
      @speakers = Util.str_list(@raw, "speakers")
      @tracks = Util.obj_list(@raw, "tracks").map { |t| TranscriptTrack.new(t) }
      @track_index = Util.opt_int(@raw, "trackIndex")
      @track_name = Util.opt_str(@raw, "trackName")
      @request_id = request_id
    end
  end

  # What process returns. A stage that did not run gives nil.
  ProcessResult = Struct.new(:job, :transcript, :scenes, keyword_init: true)

  # The API credit position. +available+ is false when credits could not be read.
  class ApiQuota < Model
    attr_reader :available, :balance_cents, :held_cents, :available_cents, :pay_as_you_go,
                :month_usage_seconds, :tier, :volume_threshold_seconds

    def initialize(raw)
      super
      @available = Util.bool(@raw, "available")
      @balance_cents = Util.opt_int(@raw, "balanceCents")
      @held_cents = Util.opt_int(@raw, "heldCents")
      @available_cents = Util.opt_int(@raw, "availableCents")
      @pay_as_you_go = Util.opt_bool(@raw, "payAsYouGo")
      @month_usage_seconds = Util.opt_int(@raw, "monthUsageSeconds")
      @tier = Util.opt_str(@raw, "tier")
      @volume_threshold_seconds = Util.opt_int(@raw, "volumeThresholdSeconds")
    end
  end

  # GET /quota. Legacy desktop fields are readable through +to_h+.
  class Quota < Model
    attr_reader :api, :request_id

    def initialize(raw, request_id = nil)
      super(raw)
      @api = ApiQuota.new(Util.obj(@raw, "api"))
      @request_id = request_id
    end
  end

  # US cents per footage-hour, per stage.
  class PricingTier < Model
    attr_reader :vision_cents_per_hour, :transcript_cents_per_hour, :volume_vision_cents_per_hour,
                :volume_transcript_cents_per_hour, :all_cents_per_hour, :volume_all_cents_per_hour

    def initialize(raw)
      super
      @vision_cents_per_hour = Util.int(@raw, "visionCentsPerHour")
      @transcript_cents_per_hour = Util.int(@raw, "transcriptCentsPerHour")
      @volume_vision_cents_per_hour = Util.int(@raw, "volumeVisionCentsPerHour")
      @volume_transcript_cents_per_hour = Util.int(@raw, "volumeTranscriptCentsPerHour")
      @all_cents_per_hour = Util.int(@raw, "allCentsPerHour")
      @volume_all_cents_per_hour = Util.int(@raw, "volumeAllCentsPerHour")
    end
  end

  # GET /pricing. +raw+ is the camera-RAW price tier (the raw JSON is +to_h+).
  class Pricing < Model
    attr_reader :currency, :unit, :standard, :volume_threshold_seconds, :min_billable_seconds,
                :rounding, :request_id

    def initialize(raw, request_id = nil)
      super(raw)
      @currency = Util.str(@raw, "currency")
      @unit = Util.str(@raw, "unit")
      @standard = PricingTier.new(Util.obj(@raw, "standard"))
      @raw_tier = PricingTier.new(Util.obj(@raw, "raw"))
      @volume_threshold_seconds = Util.int(@raw, "volumeThresholdSeconds")
      @min_billable_seconds = Util.int(@raw, "minBillableSeconds")
      @rounding = Util.opt_str(@raw, "rounding")
      @request_id = request_id
    end

    # The camera-RAW price tier.
    def raw
      @raw_tier
    end
  end

  # GET /pricing/estimate: the exact charge if every requested stage completes.
  class PriceEstimate < Model
    attr_reader :cents, :usd, :currency, :billable_seconds, :duration_seconds, :tier, :mode,
                :audio_tracks, :prior_usage_seconds, :request_id

    def initialize(raw, request_id = nil)
      super(raw)
      @cents = Util.int(@raw, "cents")
      @usd = Util.float(@raw, "usd")
      @currency = Util.str(@raw, "currency")
      @billable_seconds = Util.int(@raw, "billableSeconds")
      @duration_seconds = Util.opt_float(@raw, "durationSeconds")
      @tier = Util.str(@raw, "tier")
      @mode = Util.str(@raw, "mode")
      @audio_tracks = Util.int(@raw, "audioTracks")
      @prior_usage_seconds = Util.int(@raw, "priorUsageSeconds")
      @request_id = request_id
    end
  end

  # Which camera RAW families are enabled.
  class RawFormats < Model
    attr_reader :r3d, :braw, :arri

    def initialize(raw)
      super
      @r3d = Util.bool(@raw, "r3d")
      @braw = Util.bool(@raw, "braw")
      @arri = Util.bool(@raw, "arri")
    end
  end

  # Upload and duration limits.
  class FormatLimits < Model
    attr_reader :standard_max_bytes, :raw_max_bytes, :max_duration_sec, :upload_url_expiry_seconds

    def initialize(raw)
      super
      @standard_max_bytes = Util.opt_int(@raw, "standardMaxBytes")
      @raw_max_bytes = Util.opt_int(@raw, "rawMaxBytes")
      @max_duration_sec = Util.opt_int(@raw, "maxDurationSec")
      @upload_url_expiry_seconds = Util.opt_int(@raw, "uploadUrlExpirySeconds")
    end
  end

  # GET /formats: accepted formats and limits.
  class Formats < Model
    attr_reader :standard, :audio_only, :raw_extensions, :blocked, :unknown_extensions, :limits,
                :request_id

    def initialize(raw, request_id = nil)
      super(raw)
      @standard = Util.str_list(@raw, "standard")
      @audio_only = Util.str_list(@raw, "audioOnly")
      @raw_formats = RawFormats.new(Util.obj(@raw, "raw"))
      @raw_extensions = Util.str_map(@raw, "rawExtensions")
      @blocked = Util.str_list(@raw, "blocked")
      @unknown_extensions = Util.opt_str(@raw, "unknownExtensions")
      @limits = FormatLimits.new(Util.obj(@raw, "limits"))
      @request_id = request_id
    end

    # The enabled camera RAW families.
    def raw
      @raw_formats
    end
  end

  # A verified webhook. +id+ is the webhook-id header: dedupe on it.
  class WebhookEvent < Model
    attr_reader :id, :type, :timestamp, :data, :links

    def initialize(raw, event_id)
      super(raw)
      @id = event_id
      @type = Util.str(@raw, "type")
      @timestamp = Util.str(@raw, "timestamp")
      @data = Job.new(Util.obj(@raw, "data"))
      @links = Util.str_map(@raw, "links")
    end
  end

  # One entry of the webhook delivery log.
  class WebhookDelivery < Model
    attr_reader :id, :job_id, :event_type, :url_host, :status, :attempts, :last_status, :last_error,
                :disabled, :delivered_at, :created_at

    def initialize(raw)
      super
      @id = Util.str(@raw, "id")
      @job_id = Util.str(@raw, "jobId")
      @event_type = Util.str(@raw, "eventType")
      @url_host = Util.opt_str(@raw, "urlHost")
      @status = Util.str(@raw, "status")
      @attempts = Util.int(@raw, "attempts")
      @last_status = Util.opt_int(@raw, "lastStatus")
      @last_error = Util.opt_str(@raw, "lastError")
      @disabled = Util.bool(@raw, "disabled")
      @delivered_at = Util.opt_str(@raw, "deliveredAt")
      @created_at = Util.opt_str(@raw, "createdAt")
    end
  end

  # POST /webhooks/test. +status_code+ is 0 when the receiver gave no response.
  class WebhookTestResult < Model
    attr_reader :delivered, :status_code, :latency_ms, :error, :request_id

    def initialize(raw, request_id = nil)
      super(raw)
      @delivered = Util.bool(@raw, "delivered")
      @status_code = Util.int(@raw, "statusCode")
      @latency_ms = Util.opt_int(@raw, "latencyMs")
      @error = Util.opt_str(@raw, "error")
      @request_id = request_id
    end
  end

  # An extra audio track (up to 16). Upload flow: +file+ (path, IO); URL flow: +url+.
  # A plain Hash with the same keys works too.
  AudioTrack = Struct.new(:file, :url, :file_name, :label, :sync_mode, :offset_ms,
                          :per_channel_transcription, :channels, :download_token, keyword_init: true)

  # One clip of batches.create. A plain Hash with the same keys works too.
  BatchClip = Struct.new(:source_url, :file_name, :download_token, :provider, :metadata, keyword_init: true)
end
