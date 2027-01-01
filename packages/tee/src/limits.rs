//! Operator ceilings for one attempt. Never include them in the signed policy.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProgramLimits {
    pub max_json_depth: u8,
    pub max_expression_depth: u8,
    pub max_payload_bytes: usize,
    pub max_steps: usize,
    pub max_array_bytes: usize,
}

impl ProgramLimits {
    pub const MAX: Self = Self {
        max_json_depth: 32,
        max_expression_depth: 32,
        max_payload_bytes: 65_536,
        max_steps: 16_384,
        max_array_bytes: 1_048_576,
    };

    pub fn valid(self) -> bool {
        (1..=Self::MAX.max_json_depth).contains(&self.max_json_depth)
            && (1..=Self::MAX.max_expression_depth).contains(&self.max_expression_depth)
            && (1..=Self::MAX.max_payload_bytes).contains(&self.max_payload_bytes)
            && (1..=Self::MAX.max_steps).contains(&self.max_steps)
            && (1..=Self::MAX.max_array_bytes).contains(&self.max_array_bytes)
    }
}
