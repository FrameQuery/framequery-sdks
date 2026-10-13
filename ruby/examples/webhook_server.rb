# frozen_string_literal: true

# A minimal webhook receiver over a plain TCP socket. In Rails or Sinatra pass request.raw_post /
# request.body.read and request.headers (or the Rack env) instead.
#
#   FRAMEQUERY_WEBHOOK_SECRET=whsec_... ruby -Ilib examples/webhook_server.rb

require "framequery"
require "socket"

server = TCPServer.new(8080)
loop do
  sock = server.accept
  sock.gets("\r\n") # request line
  headers = {}
  while (line = sock.gets("\r\n")) && line != "\r\n"
    name, value = line.chomp("\r\n").split(":", 2)
    headers[name] = value.to_s.strip
  end
  body = sock.read(headers.find { |k, _| k.casecmp?("content-length") }&.last.to_i)
  begin
    event = FrameQuery::Webhooks.unwrap(body, headers) # verify the raw bytes; secret from the env
    # Respond 2xx within 10 s and do the work asynchronously; dedupe on event.id.
    Thread.new { puts "#{event.id} #{event.type}: job #{event.data.job_id} is #{event.data.state}" }
    sock.write("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
  rescue FrameQuery::WebhookVerificationError => e
    sock.write("HTTP/1.1 400 Bad Request\r\nContent-Length: #{e.reason.bytesize}\r\nConnection: close\r\n\r\n#{e.reason}")
  ensure
    sock.close
  end
end
