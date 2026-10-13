# frozen_string_literal: true

# Ruby SDK for the FrameQuery API: scene detection, frame captions and transcripts for any video
# or audio file. The cross-language behaviour (retries, polling, uploads, webhooks) is specified in
# DESIGN.md at the root of the SDK repository.
#
#   client = FrameQuery::Client.new # reads FRAMEQUERY_API_KEY
#   result = client.process("interview.mp4") # or an https:// URL
#   puts result.transcript&.text
module FrameQuery
end

require_relative "framequery/version"
require_relative "framequery/util"
require_relative "framequery/errors"
require_relative "framequery/models"
require_relative "framequery/transport"
require_relative "framequery/uploads"
require_relative "framequery/pagination"
require_relative "framequery/webhooks"
require_relative "framequery/resources"
require_relative "framequery/client"
