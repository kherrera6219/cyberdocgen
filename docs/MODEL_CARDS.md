# AI Model Cards

## Overview

This document provides model cards for the AI models integrated into CyberDocGen (`cyberdocgen@2.4.0`), following the Google Model Cards framework and NIST AI RMF transparency requirements.

---

## Model Card: GPT-5.4 / GPT-5-mini (OpenAI)

### Model Overview
| Field | Value |
|-------|-------|
| **Model Name** | `gpt-5.4` (Primary) / `gpt-5-mini` (Fallback) |
| **Provider** | OpenAI |
| **Model Type** | Large Language Model |
| **Use Case in CyberDocGen** | Document generation, compliance analysis, chatbot |
| **Configuration** | `OPENAI_PRIMARY_MODEL` / `OPENAI_FALLBACK_MODEL` |

### Intended Use
- **Primary Uses**: Compliance document generation, policy writing, gap analysis
- **Users**: Compliance officers, security teams, auditors
- **Out-of-scope Uses**: Legal advice, final compliance decisions without human review

### Performance
| Metric | Value | Notes |
|--------|-------|-------|
| Response latency | 2–15s typical | Varies by prompt complexity |
| Context window | 128K tokens | Sufficient for large documents |
| Accuracy (internal testing) | ~92% | On compliance Q&A benchmarks |

### Limitations
- May generate plausible but incorrect compliance information
- Knowledge cutoff limits awareness of recent regulation changes
- Can produce verbose output requiring editing
- Requires human verification for all outputs

### Ethical Considerations
- No PII training data from CyberDocGen users (fail-closed PII/secret redaction runs prior to egress)
- Outputs reviewed before use
- Bias monitoring through multi-model comparison

### CyberDocGen Integration
```typescript
// Usage in AI orchestrator
model: "gpt-5.4" // fallback: "gpt-5-mini"
temperature: 0.3  // More deterministic for compliance
maxTokens: 4000
```

---

## Model Card: Claude Sonnet 4.6 / Claude Opus 4.6 (Anthropic)

### Model Overview
| Field | Value |
|-------|-------|
| **Model Name** | `claude-sonnet-4-6` (Primary) / `claude-opus-4-6` (Fallback) |
| **Provider** | Anthropic |
| **Model Type** | Large Language Model |
| **Use Case in CyberDocGen** | Complex analysis, document review, reasoning tasks |
| **Configuration** | `ANTHROPIC_PRIMARY_MODEL` / `ANTHROPIC_FALLBACK_MODEL` |

### Intended Use
- **Primary Uses**: Document analysis, compliance reasoning, quality assessment
- **Users**: Compliance teams reviewing complex requirements
- **Out-of-scope Uses**: Autonomous decision making

### Performance
| Metric | Value | Notes |
|--------|-------|-------|
| Response latency | 3–20s typical | Longer for complex analysis |
| Context window | 200K tokens | Strong for large document analysis |
| Accuracy (internal testing) | ~94% | Strong on nuanced compliance questions |

### Limitations
- Longer response times for complex queries
- May be overly cautious in recommendations
- Higher API cost than lightweight fallback models
- Requires structured prompting for best results

### Ethical Considerations
- Constitutional AI training reduces harmful outputs
- Explicit content filtering
- Transparent about limitations

### CyberDocGen Integration
```typescript
// Usage for complex analysis
model: "claude-sonnet-4-6" // fallback: "claude-opus-4-6"
temperature: 0.2  // Highly deterministic
maxTokens: 8000   // Allow detailed analysis
```

---

## Model Card: Gemini 2.5 Pro / Gemini 2.5 Flash (Google)

### Model Overview
| Field | Value |
|-------|-------|
| **Model Name** | `gemini-2.5-pro` (Primary) / `gemini-2.5-flash` (Fallback) |
| **Provider** | Google DeepMind |
| **Model Type** | Multimodal LLM |
| **Use Case in CyberDocGen** | Architecture diagram vision extraction, multimodal evidence review, document processing, fallback model |
| **Configuration** | `GEMINI_PRO_MODEL` / `GEMINI_FLASH_MODEL` |

### Intended Use
- **Primary Uses**: Multimodal architecture diagram-to-graph extraction, image evidence verification, document processing, fallback generation
- **Users**: All CyberDocGen users
- **Out-of-scope Uses**: Unreviewed legal/regulatory determinations

### Performance
| Metric | Value | Notes |
|--------|-------|-------|
| Response latency | 1–10s typical | Fast multimodal & fallback response |
| Context window | 1M tokens | High capacity for large compliance artifacts |
| Accuracy (internal testing) | ~90% | Strong multimodal and general compliance capability |

### Limitations
- Vision extraction accuracy depends on diagram clarity and resolution
- Occasional formatting variance requiring human validation

### Ethical Considerations
- Google's AI Principles applied
- Safety filters enabled
- Enterprise data handling & residency controls enforced via `enforceAIEgressPolicy`

### CyberDocGen Integration
```typescript
// Usage for multimodal vision and orchestration fallback
model: "gemini-2.5-pro" // fallback: "gemini-2.5-flash"
temperature: 0.3
maxTokens: 4000
```

---

## Model Selection Logic

CyberDocGen uses policy-driven multi-model routing (`modelRoutingPolicyService`):

```text
┌─────────────────┐
│  User Request   │
└────────┬────────┘
         │
    ┌────▼────┐
    │ Analyze │
    │  Task   │
    └────┬────┘
         │
    ┌────┴───────────────────────────────┐
    │                                    │
┌───▼───┐    ┌────────────────────┐    ┌──────────────────────────┐
│GPT-5.4│    │ Claude Sonnet 4.6  │    │ Gemini 2.5 Pro / Flash   │
│/ mini │    │ / Opus 4.6         │    │  (Vision / Fallback)     │
└───┬───┘    └─────────┬──────────┘    └────────────┬─────────────┘
    │                  │                            │
    └──────────────────┴────────────┬───────────────┘
                                    │
                             ┌──────▼──────┐
                             │  Guardrails │
                             │ & Egress    │
                             └──────┬──────┘
                                    │
                             ┌──────▼──────┐
                             │   Response  │
                             └─────────────┘
```

---

## Guardrails Applied

All external AI calls pass through (`aiGuardrailsService` & `enforceAIEgressPolicy`):
1. **Linear-time, ReDoS-safe PII/PHI & secret redaction** before egress
2. **Prompt injection detection** before sending
3. **Residency, HIPAA BAA/ZDR & `AIR_GAP_MODE` egress gating**
4. **Opt-in output moderation** (`ENABLE_OPENAI_MODERATION=true`, receiving redacted text only)
5. **Per-provider circuit breakers and token/cost budget enforcement**

---

## Responsible AI Practices

1. **Human oversight**: All outputs require human review before approval
2. **Transparency**: Users see model attribution and AI usage disclosures
3. **Feedback loop**: Users can regenerate, edit, or report issues
4. **Regular audits**: Periodic accuracy, bias, and guardrail reviews
5. **Model updates**: Verified against `tests/ai/` before production rollout

---

**Document Owner**: AI Engineering Team  
**Review Schedule**: Quarterly (or on model catalog updates)
