# frozen_string_literal: true

module FrameQuery
  # Lenient readers over decoded JSON: a value of the wrong type is treated as absent, never
  # raised (DESIGN.md section 5.4).
  module Util
    module_function

    def str(hash, key, default = "")
      value = hash[key]
      value.is_a?(String) ? value : default
    end

    def opt_str(hash, key)
      value = hash[key]
      value.is_a?(String) ? value : nil
    end

    def opt_int(hash, key)
      value = hash[key]
      return value if value.is_a?(Integer)
      return value.to_i if value.is_a?(Float) && value.finite? && value == value.floor

      nil
    end

    def int(hash, key, default = 0)
      value = opt_int(hash, key)
      value.nil? ? default : value
    end

    def opt_float(hash, key)
      value = hash[key]
      value.is_a?(Integer) || value.is_a?(Float) ? value.to_f : nil
    end

    def float(hash, key, default = 0.0)
      value = opt_float(hash, key)
      value.nil? ? default : value
    end

    def opt_bool(hash, key)
      value = hash[key]
      [true, false].include?(value) ? value : nil
    end

    def bool(hash, key, default = false)
      value = opt_bool(hash, key)
      value.nil? ? default : value
    end

    def obj(hash, key)
      value = hash[key]
      value.is_a?(Hash) ? value : {}
    end

    def opt_obj(hash, key)
      value = hash[key]
      value.is_a?(Hash) ? value : nil
    end

    def str_map(hash, key)
      obj(hash, key).select { |k, v| k.is_a?(String) && v.is_a?(String) }
    end

    def str_list(hash, key)
      value = hash[key]
      value.is_a?(Array) ? value.select { |x| x.is_a?(String) } : []
    end

    def obj_list(hash, key)
      value = hash[key]
      value.is_a?(Array) ? value.select { |x| x.is_a?(Hash) } : []
    end

    # Percent-encodes everything but RFC 3986 unreserved characters (for path segments).
    def path_segment(value)
      value.to_s.b.gsub(/[^A-Za-z0-9\-._~]/n) { |c| format("%%%02X", c.ord) }
    end

    # "3600" for 3600.0, "2699.2" for 2699.2 (the API's query format).
    def format_number(value)
      return value.to_s if value.is_a?(Integer)
      return value.to_i.to_s if value.is_a?(Float) && value.finite? && value == value.floor

      value.to_s
    end

    # Parameter objects: a Hash (symbol or string keys) or a Struct, as a Hash with symbol keys.
    def param_hash(value)
      hash = value.respond_to?(:to_h) ? value.to_h : value
      raise ArgumentError, "expected a Hash or Struct, got #{value.class}" unless hash.is_a?(Hash)

      hash.transform_keys(&:to_sym)
    end
  end
end
