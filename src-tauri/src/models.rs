use serde::Serialize;

/// Which upstream the Codex harness talks to. Every supported provider exposes
/// an OpenAI-compatible `/v1/responses` endpoint, the only wire API Codex speaks,
/// plus a `/models` catalog we fetch live.
/// Local OpenCodex proxy port (translates Codex Responses -> any provider).
/// The port ocx listens on INSIDE the runtime container. Fixed, because
/// nothing outside the container competes for it.
pub const OPENCODEX_PORT: u16 = 10100;

/// The port the APP reaches ocx on, which is not always the same number.
///
/// A user may already be running their own OpenCodex on 10100 — for their own
/// codex session, say. Hacksor used to skip publishing in that case and then go
/// on addressing 127.0.0.1:10100, which is that other instance: different
/// providers, different keys, someone else's billing, and no sign anything was
/// wrong. So the host side takes the first free port instead and the container
/// keeps 10100.
static HOST_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(OPENCODEX_PORT);

pub fn host_port() -> u16 {
    HOST_PORT.load(std::sync::atomic::Ordering::Relaxed)
}

pub fn set_host_port(port: u16) {
    HOST_PORT.store(port, std::sync::atomic::Ordering::Relaxed);
}

/// Where ocx is addressed from INSIDE the container (and by codex's config in
/// Docker mode), as opposed to [`Provider::base_url`] which is the app's view.
pub fn container_base_url() -> String {
    format!("http://127.0.0.1:{OPENCODEX_PORT}/v1")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    OpenRouter,
    Vercel,
    /// Cheaper Inference — OpenAI-compatible Responses API gateway.
    CheaperInference,
    /// abliteration.ai — OpenAI- and Anthropic-compatible gateway serving
    /// abliterated (refusal-suppressed) models.
    Abliteration,
    /// NEAR AI Cloud — OpenAI-compatible gateway whose own GPU fleet serves
    /// models inside Trusted Execution Environments, so prompts and outputs are
    /// private to the enclave. Third-party models (OpenAI, Anthropic, Gemini)
    /// are relayed under NEAR's account and do NOT inherit that guarantee.
    NearAi,
    /// OpenCodex proxy — routes to 40+ upstream providers (Ollama, Anthropic,
    /// Gemini, Groq, Together, …) by `provider/model` id.
    OpenCodex,
}

impl Provider {
    pub fn parse(s: &str) -> Self {
        match s {
            "vercel" | "vercel_gateway" | "ai_gateway" => Provider::Vercel,
            "cheaper_inference" | "cheaper-inference" | "cheaperinference" => {
                Provider::CheaperInference
            }
            "abliteration" | "abliteration_ai" | "ablit" => Provider::Abliteration,
            "near_ai" | "near-ai" | "nearai" | "near" => Provider::NearAi,
            "opencodex" | "ocx" => Provider::OpenCodex,
            _ => Provider::OpenRouter,
        }
    }

    pub const ALL: [Provider; 6] = [
        Provider::OpenRouter,
        Provider::Vercel,
        Provider::CheaperInference,
        Provider::Abliteration,
        Provider::NearAi,
        Provider::OpenCodex,
    ];

    /// UI identity of the composer selection (persisted in settings, used to
    /// filter the model catalog). NOT the Codex `model_provider` — every provider
    /// now routes through the local OpenCodex proxy (see `codex_provider_id`).
    pub fn id(self) -> &'static str {
        match self {
            Provider::OpenRouter => "openrouter",
            Provider::Vercel => "vercel",
            Provider::CheaperInference => "cheaper_inference",
            Provider::Abliteration => "abliteration",
            Provider::NearAi => "near_ai",
            Provider::OpenCodex => "opencodex",
        }
    }

    /// The Codex `model_provider` block used for a thread. All three composer
    /// providers go through the OpenCodex proxy — OpenRouter and Vercel are just
    /// filtered views over ocx's catalog — so the upstream is chosen by the
    /// `provider/model` id prefix, not by a distinct Codex provider.
    pub fn codex_provider_id(self) -> &'static str {
        "opencodex"
    }

    /// The OpenCodex upstream registry name this composer provider maps to, and
    /// the `provider/…` prefix its models carry in ocx's catalog. `None` for the
    /// OpenCodex selection itself (shows every configured upstream).
    pub fn ocx_upstream(self) -> Option<&'static str> {
        match self {
            Provider::OpenRouter => Some("openrouter"),
            Provider::Vercel => Some("vercel-ai-gateway"),
            Provider::CheaperInference => Some("cheaper-inference"),
            Provider::Abliteration => Some("abliteration"),
            Provider::NearAi => Some("near-ai"),
            Provider::OpenCodex => None,
        }
    }

    /// Extra `ocx provider add` flags for upstreams that are not in OpenCodex's
    /// built-in registry. Registry providers (openrouter, vercel-ai-gateway) are
    /// auto-configured by name; a custom one must declare its adapter and base URL.
    ///
    /// The adapter choice is NOT cosmetic. Only ocx's `openai-chat` adapter
    /// repairs tool calls a model writes into its message text instead of
    /// emitting structurally — it parses `<tool_call>` / `<function=` blocks back
    /// into real calls, and its reconciliation even special-cases `mimo-v2`
    /// models, which do this constantly. Under `openai-responses` that repair is
    /// absent, so MiMo's calls arrived as literal markup, nothing ran and the
    /// turn stalled. openrouter and vercel-ai-gateway already use openai-chat,
    /// which is why the same model behaved there.
    pub fn ocx_custom_args(self) -> &'static [&'static str] {
        match self {
            Provider::CheaperInference => &[
                "--adapter",
                "openai-chat",
                "--base-url",
                "https://api.cheaperinference.com/v1",
            ],
            // abliteration.ai is not in ocx's registry (113 providers, checked),
            // so it is configured as a custom upstream. It publishes BOTH an
            // OpenAI Responses surface (/v1/responses) and Chat Completions
            // (/v1/chat/completions); `openai-chat` is chosen deliberately, for
            // the same reason Cheaper Inference uses it: only that adapter
            // repairs a tool call a model writes into its message text instead
            // of emitting it structurally. Abliterated models are community
            // fine-tunes, exactly the population that gets this wrong.
            Provider::Abliteration => &[
                "--adapter",
                "openai-chat",
                "--base-url",
                "https://api.abliteration.ai/v1",
            ],
            // NEAR AI is not in ocx's registry either (107 presets, checked),
            // so it is a custom upstream. `openai-chat` for the same reason as
            // the two above: most of NEAR's own TEE-hosted models are open
            // weights (GLM, Qwen, Kimi, gpt-oss), which is exactly the
            // population that writes tool calls into message text instead of
            // emitting them structurally, and only that adapter repairs them.
            Provider::NearAi => &[
                "--adapter",
                "openai-chat",
                "--base-url",
                "https://cloud-api.near.ai/v1",
            ],
            _ => &[],
        }
    }

    /// Everything now talks to the local OpenCodex proxy.
    /// The app's own route to the proxy. See [`host_port`].
    pub fn base_url(self) -> String {
        format!("http://127.0.0.1:{}/v1", host_port())
    }

    pub fn models_url(self) -> String {
        format!("http://127.0.0.1:{}/v1/models", host_port())
    }

    pub fn env_key(self) -> &'static str {
        match self {
            Provider::OpenRouter => "OPENROUTER_API_KEY",
            Provider::Vercel => "AI_GATEWAY_API_KEY",
            Provider::CheaperInference => "CHEAPER_INFERENCE_API_KEY",
            Provider::Abliteration => "ABLITERATION_API_KEY",
            Provider::NearAi => "NEAR_AI_API_KEY",
            Provider::OpenCodex => "OPENCODEX_API_AUTH_TOKEN",
        }
    }

    /// The catalog is served by the local proxy, so no key is needed to list.
    pub fn models_need_key(self) -> bool {
        false
    }

    /// All providers are served by the OpenCodex proxy Hacksor manages.
    pub fn is_local_proxy(self) -> bool {
        true
    }

    pub fn display(self) -> &'static str {
        match self {
            Provider::OpenRouter => "OpenRouter",
            Provider::Vercel => "Vercel AI Gateway",
            Provider::CheaperInference => "Cheaper Inference",
            Provider::Abliteration => "abliteration.ai",
            Provider::NearAi => "NEAR AI Cloud (TEE)",
            Provider::OpenCodex => "OpenCodex (any provider)",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ProviderInfo {
    pub id: &'static str,
    pub display: &'static str,
}

pub fn provider_list() -> Vec<ProviderInfo> {
    Provider::ALL
        .iter()
        .map(|p| ProviderInfo {
            id: p.id(),
            display: p.display(),
        })
        .collect()
}

/// A model as surfaced to the UI, fetched live from a provider catalog.
#[derive(Debug, Clone, Serialize)]
pub struct ModelInfo {
    /// Provider slug, passed straight to the Codex harness as the model id.
    pub id: String,
    pub display_name: String,
    pub description: String,
    pub context_length: Option<u64>,
    pub supports_vision: bool,
    pub prompt_price: Option<String>,
    /// Heuristic Codex reasoning effort for this model.
    pub reasoning_effort: String,
}

/// Parse JSON out of command output that may carry unrelated lines around it.
///
/// `ocx` prints advisories to stderr — 2.84 added "Legacy Unix shim requires
/// explicit migration" — and the container exec helper deliberately MERGES
/// stderr into the captured output so a failure can be reported. A strict parse
/// of the whole buffer then fails, and because the catalog parse falls back to
/// an empty list, a perfectly good 973-model catalog surfaced as "no models for
/// this provider". Try the whole buffer first, then the bracketed payload.
pub fn parse_json_lenient<T: serde::de::DeserializeOwned>(out: &str) -> Option<T> {
    if let Ok(v) = serde_json::from_str::<T>(out.trim()) {
        return Some(v);
    }
    let a = out.find(['[', '{'])?;
    let b = out.rfind([']', '}'])?;
    if b <= a {
        return None;
    }
    serde_json::from_str::<T>(&out[a..=b]).ok()
}

/// Parse the JSON array from `ocx models live --json` into the subset that
/// belongs to `upstream` (e.g. `openrouter`, `vercel-ai-gateway`), or EVERY
/// model ocx can route to when `upstream` is `None`. This is the authoritative
/// live catalog — ocx does NOT expose provider models on `/v1/models`, only its
/// own native models, so per-provider selection must read this instead.
///
/// The `None` view used to keep only `native == true`. That hid every upstream
/// the user had configured in ocx itself: a working `anthropic` provider with 12
/// Claude models was in the catalog but reachable from no selection at all, so
/// the OpenCodex picker showed 8 native OpenAI entries out of 973 and looked
/// broken.
///
/// It is not the whole catalog either. The resale gateways — OpenRouter, Vercel,
/// Cheaper Inference — each have their OWN entry in the composer, so repeating
/// their ~950 models here just duplicates those pickers and buries everything
/// else. The OpenCodex view is therefore "the upstreams no other selection
/// covers": ocx's direct, first-party routes (Anthropic, the Codex-login OpenAI
/// models) plus anything else configured in ocx by hand. The exclusion list is
/// derived from `Provider::ocx_upstream`, so adding a composer provider removes
/// it from this view automatically instead of drifting.
pub fn parse_live_models(json: &str, upstream: Option<&str>) -> Vec<ModelInfo> {
    let arr: Vec<serde_json::Value> = parse_json_lenient(json).unwrap_or_default();
    let mut models: Vec<ModelInfo> = arr
        .iter()
        .filter(|m| match upstream {
            // A provider view: only that upstream's models.
            Some(u) => m.get("provider").and_then(|p| p.as_str()) == Some(u),
            // OpenCodex view: direct routes only, never the gateways that have
            // a composer entry of their own.
            None => {
                let prov = m.get("provider").and_then(|p| p.as_str()).unwrap_or("");
                !Provider::ALL
                    .iter()
                    .filter_map(|p| p.ocx_upstream())
                    .any(|covered| covered == prov)
            }
        })
        .filter_map(parse_live_model)
        .collect();
    models.sort_by(|a, b| a.id.to_lowercase().cmp(&b.id.to_lowercase()));
    models
}

fn parse_live_model(v: &serde_json::Value) -> Option<ModelInfo> {
    // `namespaced` is the id ocx routes on (e.g. `openrouter/~anthropic/…`);
    // `id` is the shorter per-provider slug used as the label.
    let id = v.get("namespaced").and_then(|x| x.as_str())?.to_string();
    let display_name = v
        .get("id")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&id)
        .to_string();
    let context_length = v
        .get("contextWindow")
        .or_else(|| v.get("context_window"))
        .and_then(|c| c.as_u64());
    let supports_vision = v
        .get("inputModalities")
        .and_then(|m| m.as_array())
        .map(|a| a.iter().any(|x| x.as_str() == Some("image")))
        .unwrap_or(false);
    let reasoning_effort = v
        .get("defaultReasoningEffort")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| infer_effort(&id).to_string());
    Some(ModelInfo {
        id,
        display_name,
        description: String::new(),
        context_length,
        supports_vision,
        prompt_price: None,
        reasoning_effort,
    })
}

/// Heuristic mapping of a model slug to a Codex reasoning effort. Lightweight
/// "flash/mini/fast/nano" variants get low effort; everything else defaults high.
pub fn infer_effort(slug: &str) -> &'static str {
    let s = slug.to_lowercase();
    if s.contains("flash") || s.contains("mini") || s.contains("nano") || s.contains("fast") || s.contains("lite") || s.contains("haiku") {
        "low"
    } else if s.contains("air") || s.contains("small") {
        "medium"
    } else {
        "high"
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::truncate;

    #[test]
    fn provider_parse_roundtrips_ids() {
        for p in Provider::ALL {
            assert_eq!(Provider::parse(p.id()), p, "parse({}) should roundtrip", p.id());
        }
        // Unknown strings fall back to OpenRouter (the default provider).
        assert_eq!(Provider::parse("nonsense"), Provider::OpenRouter);
    }

    #[test]
    fn the_container_keeps_10100_whatever_port_the_app_uses() {
        // The two sides are addressed differently on purpose: codex inside the
        // container always reaches ocx on 10100, while the app may have been
        // pushed onto another published port because the user runs their own
        // OpenCodex. Writing the app's port into codex's config would send it
        // to a port that does not exist in its namespace.
        set_host_port(10107);
        assert!(Provider::OpenCodex.base_url().contains("10107"));
        assert!(Provider::OpenCodex.models_url().contains("10107"));
        assert!(container_base_url().contains("10100"));
        assert!(!container_base_url().contains("10107"));
        set_host_port(OPENCODEX_PORT);
        assert!(Provider::OpenCodex.base_url().contains("10100"));
    }

    #[test]
    fn all_providers_route_through_opencodex_proxy() {
        // Every composer provider now talks to the local OpenCodex proxy on the
        // pinned port and creates its Codex thread under the "opencodex" block;
        // the upstream is chosen by the model-id prefix.
        for p in Provider::ALL {
            assert!(p.is_local_proxy(), "{} should route via the proxy", p.id());
            // The SHAPE, not the number: another test moves the host port, and
            // comparing against a global that a parallel test can change makes
            // this fail at random rather than when something is wrong.
            assert!(p.base_url().starts_with("http://127.0.0.1:"), "{}", p.base_url());
            assert!(p.base_url().ends_with("/v1"), "{}", p.base_url());
            assert!(p.models_url().ends_with("/v1/models"), "{}", p.models_url());
            assert_eq!(p.codex_provider_id(), "opencodex");
            assert!(!p.models_need_key());
        }
        // Upstream mapping / catalog prefixes.
        assert_eq!(Provider::OpenRouter.ocx_upstream(), Some("openrouter"));
        assert_eq!(Provider::Vercel.ocx_upstream(), Some("vercel-ai-gateway"));
        assert_eq!(Provider::CheaperInference.ocx_upstream(), Some("cheaper-inference"));
        assert_eq!(Provider::OpenCodex.ocx_upstream(), None);
        assert_eq!(Provider::OpenRouter.env_key(), "OPENROUTER_API_KEY");
    }

    #[test]
    fn only_non_registry_upstreams_carry_custom_args() {
        // Cheaper Inference is not in ocx's provider registry, so `provider add`
        // must pass its adapter + base URL; registry providers take neither.
        let args = Provider::CheaperInference.ocx_custom_args();
        // openai-chat specifically: it is the only adapter that repairs tool
        // calls emitted as message text (see ocx_custom_args).
        assert!(args.contains(&"--adapter") && args.contains(&"openai-chat"));
        assert!(args.contains(&"https://api.cheaperinference.com/v1"));
        assert!(Provider::OpenRouter.ocx_custom_args().is_empty());
        assert!(Provider::Vercel.ocx_custom_args().is_empty());
        assert!(Provider::OpenCodex.ocx_custom_args().is_empty());
    }

    #[test]
    fn near_ai_is_a_custom_tee_upstream() {
        // Not in ocx's registry (107 presets, checked), so `provider add` has to
        // carry its adapter and base URL, exactly like the other two customs.
        let args = Provider::NearAi.ocx_custom_args();
        assert!(args.contains(&"--adapter") && args.contains(&"openai-chat"));
        assert!(args.contains(&"https://cloud-api.near.ai/v1"));
        assert_eq!(Provider::NearAi.ocx_upstream(), Some("near-ai"));
        assert_eq!(Provider::NearAi.env_key(), "NEAR_AI_API_KEY");
        // Every spelling the settings file or a hand edit might hold.
        for alias in ["near_ai", "near-ai", "nearai", "near"] {
            assert_eq!(Provider::parse(alias), Provider::NearAi, "parse({alias})");
        }
        // Having its own composer entry means the OpenCodex view must NOT also
        // list its models, or the same model appears under two providers.
        // NEAR's own ids carry a vendor prefix (`zai-org/GLM-5.1-FP8`). ocx
        // flattens that slash to a dash in the id it routes on and keeps the
        // readable one as the label, so `namespaced` has exactly one slash.
        // Shape taken from a live `ocx models live --provider openrouter`,
        // which does the same to `~anthropic/claude-fable-latest`.
        let catalog = r#"[
            {"namespaced":"near-ai/~zai-org-GLM-5.1-FP8","id":"~zai-org/GLM-5.1-FP8","provider":"near-ai"},
            {"namespaced":"anthropic/claude-opus-4-6","id":"claude-opus-4-6","provider":"anthropic"}
        ]"#;
        let mine = parse_live_models(catalog, Some("near-ai"));
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].id, "near-ai/~zai-org-GLM-5.1-FP8");
        assert_eq!(mine[0].display_name, "~zai-org/GLM-5.1-FP8");
        let direct = parse_live_models(catalog, None);
        assert!(direct.iter().all(|m| !m.id.starts_with("near-ai/")), "{direct:?}");
    }

    #[test]
    fn opencodex_view_lists_every_configured_upstream() {
        // A catalog like the real one: ocx's own native models plus the
        // upstreams the user configured in ocx (anthropic here).
        let raw = r#"[
          {"provider":"openai","id":"gpt-6-sol","namespaced":"gpt-6-sol","native":true},
          {"provider":"anthropic","id":"claude-opus-5","namespaced":"anthropic/claude-opus-5"},
          {"provider":"openrouter","id":"x","namespaced":"openrouter/x"}
        ]"#;
        // The OpenCodex selection reaches ocx's DIRECT routes — the native
        // OpenAI models and the hand-configured anthropic upstream — but not
        // openrouter, which has its own entry in the composer.
        let all = parse_live_models(raw, None);
        assert_eq!(all.len(), 2, "OpenCodex view should list direct routes only: {all:?}");
        assert!(all.iter().any(|m| m.id == "anthropic/claude-opus-5"), "anthropic upstream missing");
        assert!(all.iter().any(|m| m.id == "gpt-6-sol"), "native model missing");
        assert!(!all.iter().any(|m| m.id.starts_with("openrouter/")), "gateway duplicated into the OpenCodex view");
        // Per-provider views stay filtered to their own upstream.
        let only = parse_live_models(raw, Some("anthropic"));
        assert_eq!(only.len(), 1);
        assert_eq!(only[0].id, "anthropic/claude-opus-5");
        assert!(parse_live_models(raw, Some("vercel-ai-gateway")).is_empty());
    }

    #[test]
    fn catalog_survives_ocx_stderr_banners() {
        // The exec helper merges stderr into the captured output, so the real
        // payload arrives wrapped in ocx advisories. This is what silently
        // emptied the model picker after the image moved to ocx 2.84.
        let body = r#"[{"provider":"vercel-ai-gateway","id":"m","namespaced":"vercel-ai-gateway/m"}]"#;
        let banner = "\u{26a0}\u{fe0f}  Legacy Unix shim requires explicit migration: run ocx codex-shim install";
        for raw in [
            format!("{body}"),
            format!("{body}\n{banner}"),
            format!("{banner}\n{body}"),
            format!("{banner}\n{body}\n{banner}"),
        ] {
            let got = parse_live_models(&raw, Some("vercel-ai-gateway"));
            assert_eq!(got.len(), 1, "banner broke the parse: {raw:?}");
            assert_eq!(got[0].id, "vercel-ai-gateway/m");
        }
        // Still yields nothing when there is genuinely no payload.
        assert!(parse_live_models(banner, Some("vercel-ai-gateway")).is_empty());
        assert!(parse_live_models("", Some("vercel-ai-gateway")).is_empty());
    }

    #[test]
    fn infer_effort_matches_model_families() {
        assert_eq!(infer_effort("openai/gpt-4o-mini"), "low");
        assert_eq!(infer_effort("google/gemini-2.5-flash"), "low");
        assert_eq!(infer_effort("anthropic/claude-3.5-haiku"), "low");
        assert_eq!(infer_effort("z-ai/glm-4.6-air"), "medium");
        assert_eq!(infer_effort("deepseek/deepseek-r1"), "high");
        assert_eq!(infer_effort("openai/gpt-5"), "high");
    }

    #[test]
    fn truncate_respects_char_boundaries() {
        assert_eq!(truncate("hello", 3), "hel");
        assert_eq!(truncate("hi", 10), "hi");
        // Multi-byte characters must not be split mid-codepoint.
        assert_eq!(truncate("héllo", 2), "hé");
    }
}
