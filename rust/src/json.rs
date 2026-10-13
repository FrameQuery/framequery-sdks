//! Lenient readers over decoded JSON objects.
//!
//! A value of the wrong type is treated as absent, never as an error, so one surprising field
//! cannot fail a whole response (DESIGN.md section 5.4). Every read removes the key; what is left
//! becomes the model's `extra` map (the fields this SDK version does not know).

use std::collections::HashMap;

use serde_json::{Map, Value};

/// A JSON object being consumed field by field.
#[derive(Debug, Default)]
pub(crate) struct Obj(Map<String, Value>);

impl Obj {
    /// Wraps `value`; anything but an object becomes an empty object.
    pub(crate) fn new(value: Value) -> Self {
        match value {
            Value::Object(map) => Self(map),
            _ => Self::default(),
        }
    }

    /// Removes `key`; JSON `null` counts as absent.
    fn take(&mut self, key: &str) -> Option<Value> {
        self.0.remove(key).filter(|v| !v.is_null())
    }

    pub(crate) fn contains(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }

    pub(crate) fn opt_string(&mut self, key: &str) -> Option<String> {
        match self.take(key)? {
            Value::String(s) => Some(s),
            _ => None,
        }
    }

    pub(crate) fn string(&mut self, key: &str) -> String {
        self.opt_string(key).unwrap_or_default()
    }

    pub(crate) fn opt_i64(&mut self, key: &str) -> Option<i64> {
        as_i64(&self.take(key)?)
    }

    pub(crate) fn i64(&mut self, key: &str) -> i64 {
        self.opt_i64(key).unwrap_or_default()
    }

    pub(crate) fn opt_f64(&mut self, key: &str) -> Option<f64> {
        self.take(key)?.as_f64()
    }

    pub(crate) fn f64(&mut self, key: &str) -> f64 {
        self.opt_f64(key).unwrap_or_default()
    }

    pub(crate) fn opt_bool(&mut self, key: &str) -> Option<bool> {
        self.take(key)?.as_bool()
    }

    pub(crate) fn bool(&mut self, key: &str) -> bool {
        self.opt_bool(key).unwrap_or_default()
    }

    /// The nested object at `key`, if it is one.
    pub(crate) fn obj(&mut self, key: &str) -> Option<Self> {
        match self.take(key)? {
            Value::Object(map) => Some(Self(map)),
            _ => None,
        }
    }

    /// The nested object at `key`, or an empty one.
    pub(crate) fn obj_or_empty(&mut self, key: &str) -> Self {
        self.obj(key).unwrap_or_default()
    }

    /// The string-valued entries of the object at `key`.
    pub(crate) fn str_map(&mut self, key: &str) -> HashMap<String, String> {
        match self.take(key) {
            Some(Value::Object(map)) => map
                .into_iter()
                .filter_map(|(k, v)| match v {
                    Value::String(s) => Some((k, s)),
                    _ => None,
                })
                .collect(),
            _ => HashMap::new(),
        }
    }

    fn list(&mut self, key: &str) -> Vec<Value> {
        match self.take(key) {
            Some(Value::Array(items)) => items,
            _ => Vec::new(),
        }
    }

    /// The string items of the array at `key`.
    pub(crate) fn str_list(&mut self, key: &str) -> Vec<String> {
        self.list(key)
            .into_iter()
            .filter_map(|v| match v {
                Value::String(s) => Some(s),
                _ => None,
            })
            .collect()
    }

    /// The object items of the array at `key`.
    pub(crate) fn obj_list(&mut self, key: &str) -> Vec<Self> {
        self.list(key)
            .into_iter()
            .filter_map(|v| match v {
                Value::Object(map) => Some(Self(map)),
                _ => None,
            })
            .collect()
    }

    /// The fields nobody read.
    pub(crate) fn into_extra(self) -> Map<String, Value> {
        self.0
    }
}

/// An integer, also from an integral float such as `77.0`.
pub(crate) fn as_i64(value: &Value) -> Option<i64> {
    if let Some(i) = value.as_i64() {
        return Some(i);
    }
    let f = value.as_f64()?;
    (f.fract() == 0.0 && f.abs() < 9.2e18).then_some(f as i64)
}

// Rust guideline compliant 2026-02-16
