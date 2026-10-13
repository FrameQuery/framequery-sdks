# frozen_string_literal: true

require_relative "lib/framequery/version"

Gem::Specification.new do |s|
  s.name        = "framequery"
  s.version     = FrameQuery::VERSION
  s.summary     = "Ruby SDK for the FrameQuery API"
  s.description = "Scene detection, frame captions and transcripts for any video or audio file: " \
                  "typed models, resumable uploads straight to cloud storage, retries with " \
                  "idempotency keys, auto-paging and webhook verification. net/http only, no runtime deps."
  s.authors     = ["FrameQuery"]
  s.email       = ["sdk@framequery.com"]
  s.homepage    = "https://github.com/framequery/framequery-sdks"
  s.license     = "MIT"
  s.metadata    = {
    "source_code_uri" => "https://github.com/framequery/framequery-sdks/tree/master/ruby",
    "changelog_uri" => "https://github.com/framequery/framequery-sdks/blob/master/ruby/CHANGELOG.md",
    "rubygems_mfa_required" => "true"
  }

  s.required_ruby_version = ">= 3.1"

  s.files = Dir["lib/**/*.rb"] + %w[README.md CHANGELOG.md LICENSE].select { |f| File.file?(File.join(__dir__, f)) }

  s.add_development_dependency "minitest", "~> 5.0"
  s.add_development_dependency "rake", "~> 13.0"
end
