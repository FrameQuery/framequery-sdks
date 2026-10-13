# frozen_string_literal: true

module FrameQuery
  # One page of client.jobs.list, newest first (DESIGN.md section 10).
  #
  #   client.jobs.list(state: "completed").auto_paging_each { |job| puts job.job_id }
  #
  # +each+ walks this page; +auto_paging_each+ walks every job of every page, fetching the next
  # page lazily. Pages may be short or empty while +has_more+ is true.
  class JobPage
    include Enumerable

    attr_reader :data, :has_more, :next_cursor, :request_id

    # +fetch+ is called with the next cursor and returns the next page's decoded JSON.
    def initialize(payload, fetch)
      payload = {} unless payload.is_a?(Hash)
      @payload = payload
      @data = Util.obj_list(payload, "data").map { |j| Job.new(j) }
      @has_more = payload["hasMore"] == true
      cursor = payload["nextCursor"]
      @next_cursor = cursor.is_a?(String) && !cursor.empty? ? cursor : nil
      @request_id = Util.opt_str(payload, "requestId")
      @fetch = fetch
    end

    alias has_more? has_more

    # true when next_page will fetch another page.
    def next_page?
      @has_more && !@next_cursor.nil?
    end

    alias has_next_page next_page?

    # The next page, or nil on the last page.
    def next_page
      return nil unless next_page?

      JobPage.new(@fetch.call(@next_cursor), @fetch)
    end

    # Yields this page's jobs.
    def each(&block)
      return enum_for(:each) unless block

      @data.each(&block)
      self
    end

    # Yields this page, then every following page.
    def each_page
      return enum_for(:each_page) unless block_given?

      page = self
      while page
        yield page
        page = page.next_page
      end
      self
    end

    # Yields every job of every page (an Enumerator without a block).
    def auto_paging_each(&block)
      return enum_for(:auto_paging_each) unless block

      each_page { |page| page.data.each(&block) }
      self
    end

    # The decoded JSON of this page.
    def to_h
      @payload
    end

    def inspect
      "#<FrameQuery::JobPage data=[#{@data.size} jobs] has_more=#{@has_more} next_cursor=#{@next_cursor.inspect}>"
    end
  end
end
