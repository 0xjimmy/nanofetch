package protocol

// CheckObservationTime runs on both sides. The final signed timestamp covers
// fetching, extraction, and the request for the observation document.
func CheckObservationTime(policy *FeedPolicy, h *PayloadHeader, observed uint64) error {
	if h.StartedAtMs == 0 || observed < h.StartedAtMs || observed-h.StartedAtMs > policy.EffectiveMaxDurationMs() {
		return NewStageError("time", "duration_exceeded", "invalid observation interval")
	}
	if policy.Time.Mode == "fetch" {
		if h.HasSourceTime != 0 || h.SourceTimestampMs != 0 {
			return NewStageError("time", "unexpected_source", "fetch policy has a source time")
		}
		return nil
	}
	source := h.SourceTimestampMs
	if h.HasSourceTime != 1 || source == 0 {
		return NewStageError("time", "missing_source", "event policy requires a source time")
	}
	var skew uint64
	if policy.Time.MaxClockSkewMs != nil {
		skew = *policy.Time.MaxClockSkewMs
	}
	if source > observed && source-observed > skew {
		return NewStageError("time", "future_source", "source time exceeds clock skew")
	}
	if maxAge := policy.Time.MaxSourceAgeMs; maxAge != nil && observed > source && observed-source > *maxAge {
		return NewStageError("time", "stale_source", "source time exceeds age limit")
	}
	return nil
}
