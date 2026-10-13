package framequery

import (
	"bytes"
	"encoding/json"
	"math"
)

// object is a decoded JSON object whose values stay raw, read with lenient accessors: a value
// of the wrong type is treated as absent, never as an error (DESIGN.md section 5.4).
type object map[string]json.RawMessage

// decodeObject returns nil when raw is not a JSON object.
func decodeObject(raw []byte) object {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '{' {
		return nil
	}
	var o object
	if json.Unmarshal(raw, &o) != nil || o == nil {
		return nil
	}
	return o
}

// value returns the raw value of key, or false when it is absent or null.
func (o object) value(key string) (json.RawMessage, bool) {
	v, ok := o[key]
	if !ok {
		return nil, false
	}
	v = bytes.TrimSpace(v)
	if len(v) == 0 || string(v) == "null" {
		return nil, false
	}
	return v, true
}

func (o object) has(key string) bool {
	_, ok := o[key]
	return ok
}

func (o object) optStr(key string) (string, bool) {
	v, ok := o.value(key)
	if !ok || v[0] != '"' {
		return "", false
	}
	var s string
	if json.Unmarshal(v, &s) != nil {
		return "", false
	}
	return s, true
}

func (o object) str(key string) string {
	s, _ := o.optStr(key)
	return s
}

func (o object) strOr(key, def string) string {
	if s, ok := o.optStr(key); ok {
		return s
	}
	return def
}

func (o object) num(key string) (json.Number, bool) {
	v, ok := o.value(key)
	if !ok || (v[0] != '-' && (v[0] < '0' || v[0] > '9')) {
		return "", false
	}
	var n json.Number
	if json.Unmarshal(v, &n) != nil {
		return "", false
	}
	return n, true
}

func (o object) optInt64(key string) *int64 {
	n, ok := o.num(key)
	if !ok {
		return nil
	}
	if i, err := n.Int64(); err == nil {
		return &i
	}
	f, err := n.Float64()
	if err != nil || f != math.Trunc(f) || math.Abs(f) >= 1<<63 {
		return nil
	}
	i := int64(f)
	return &i
}

func (o object) optInt(key string) *int {
	p := o.optInt64(key)
	if p == nil || *p > math.MaxInt || *p < math.MinInt {
		return nil
	}
	i := int(*p)
	return &i
}

func (o object) int64(key string) int64 {
	if p := o.optInt64(key); p != nil {
		return *p
	}
	return 0
}

func (o object) int(key string) int {
	if p := o.optInt(key); p != nil {
		return *p
	}
	return 0
}

func (o object) optFloat(key string) *float64 {
	n, ok := o.num(key)
	if !ok {
		return nil
	}
	f, err := n.Float64()
	if err != nil {
		return nil
	}
	return &f
}

func (o object) float(key string) float64 {
	if p := o.optFloat(key); p != nil {
		return *p
	}
	return 0
}

func (o object) optBool(key string) *bool {
	v, ok := o.value(key)
	if !ok {
		return nil
	}
	switch string(v) {
	case "true":
		b := true
		return &b
	case "false":
		b := false
		return &b
	}
	return nil
}

func (o object) bool(key string) bool {
	if p := o.optBool(key); p != nil {
		return *p
	}
	return false
}

// obj returns the nested object at key (nil when absent or not an object) and its raw bytes.
func (o object) obj(key string) (object, json.RawMessage) {
	v, ok := o.value(key)
	if !ok {
		return nil, nil
	}
	sub := decodeObject(v)
	if sub == nil {
		return nil, nil
	}
	return sub, v
}

// objOrEmpty is obj with an empty object for absent values.
func (o object) objOrEmpty(key string) (object, json.RawMessage) {
	sub, raw := o.obj(key)
	if sub == nil {
		return object{}, nil
	}
	return sub, raw
}

// strMap keeps the string-valued entries of the object at key; never nil.
func (o object) strMap(key string) map[string]string {
	out := map[string]string{}
	sub, _ := o.obj(key)
	for k := range sub {
		if s, ok := sub.optStr(k); ok {
			out[k] = s
		}
	}
	return out
}

func (o object) list(key string) []json.RawMessage {
	v, ok := o.value(key)
	if !ok || v[0] != '[' {
		return nil
	}
	var items []json.RawMessage
	if json.Unmarshal(v, &items) != nil {
		return nil
	}
	return items
}

// strList keeps the string items of the array at key; never nil.
func (o object) strList(key string) []string {
	out := []string{}
	for _, item := range o.list(key) {
		item = bytes.TrimSpace(item)
		if len(item) == 0 || item[0] != '"' {
			continue
		}
		var s string
		if json.Unmarshal(item, &s) == nil {
			out = append(out, s)
		}
	}
	return out
}

// objList keeps the object items of the array at key.
func (o object) objList(key string) []json.RawMessage {
	var out []json.RawMessage
	for _, item := range o.list(key) {
		item = bytes.TrimSpace(item)
		if len(item) > 0 && item[0] == '{' {
			out = append(out, item)
		}
	}
	return out
}

func cloneRaw(b []byte) json.RawMessage {
	if b == nil {
		return nil
	}
	return append(json.RawMessage(nil), b...)
}

// rawJSON gives every model its wire JSON (DESIGN.md section 5.4).
type rawJSON struct {
	raw json.RawMessage
}

// RawJSON returns the JSON object this value was parsed from, unchanged, so fields newer than
// this SDK stay readable.
func (r rawJSON) RawJSON() json.RawMessage { return r.raw }
