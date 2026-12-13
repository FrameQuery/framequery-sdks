# frozen_string_literal: true

# Processes a file or URL and prints its transcript and scenes.
#
#   FRAMEQUERY_API_KEY=YOUR_API_KEY ruby -Ilib examples/quickstart.rb interview.mp4

require "framequery"

source = ARGV.fetch(0, "https://cdn.example.com/keynote.mp4")
client = FrameQuery::Client.new # reads FRAMEQUERY_API_KEY

# Keyless: what would an hour of footage cost?
puts "one hour costs #{client.pricing.estimate(3600).cents} cents"

begin
  result = client.process(source, metadata: { "source" => "quickstart" },
                                  on_upload_progress: ->(sent, total) { puts "  uploaded #{sent}/#{total || '?'} bytes" }) do |job|
    puts "  #{job.state} (vision #{job.stages.vision.status}, transcript #{job.stages.transcript.status})"
  end
rescue FrameQuery::JobFailedError => e
  abort "job #{e.job.job_id} failed: #{e.code} at #{e.stage}"
rescue FrameQuery::RateLimitError => e
  abort "rate limited; retry in #{e.retry_after}s (request #{e.request_id})"
end

puts "Transcript: #{result.transcript.text}" if result.transcript
(result.scenes || []).each do |scene|
  puts format("[%6.1fs - %6.1fs] %s", scene.start_time, scene.end_time, scene.description)
end
puts client.jobs.transcript(result.job.job_id, format: "srt") if result.transcript
