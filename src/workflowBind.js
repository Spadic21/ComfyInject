// Workflow value binding for ComfyInject.
//
// Two ways a workflow can receive ComfyInject's values:
//
//  1. Explicit placeholders: an input whose whole value is "{{KEY}}" (ComfyInject)
//     or "%name%" (SillyTavern's built-in ComfyUI format) is replaced by the value.
//
//  2. Auto-fill: for a plain API-format export with no placeholders, the graph is
//     read and the values are written straight into the standard nodes — the
//     sampler, the empty latent, the text encoders the sampler's positive and
//     negative inputs lead back to, and the model loader its model input leads
//     back to.
//
// Explicit placeholders always win: a role that has a placeholder anywhere in the
// workflow is never auto-filled.
//
// This module is pure (no SillyTavern, no DOM) so it can be unit tested.

/** Every value ComfyInject can supply, in display order. */
export const ROLES = Object.freeze([
    "POSITIVE_PROMPT",
    "NEGATIVE_PROMPT",
    "SEED",
    "STEPS",
    "CFG",
    "SAMPLER",
    "SCHEDULER",
    "DENOISE",
    "WIDTH",
    "HEIGHT",
    "CHECKPOINT",
]);

/**
 * SillyTavern placeholder names accepted as aliases (written as "%name%").
 * The first name in each list is ST's own built-in name; the rest are common
 * variants people write by analogy with ComfyInject's names.
 */
export const ST_ALIASES = Object.freeze({
    POSITIVE_PROMPT: ["prompt"],
    NEGATIVE_PROMPT: ["negative_prompt"],
    SEED:            ["seed"],
    STEPS:           ["steps"],
    CFG:             ["scale", "cfg"],
    SAMPLER:         ["sampler"],
    SCHEDULER:       ["scheduler"],
    DENOISE:         ["denoise"],
    WIDTH:           ["width"],
    HEIGHT:          ["height"],
    CHECKPOINT:      ["model", "checkpoint"],
});

const ROLE_LABELS = Object.freeze({
    POSITIVE_PROMPT: "prompt",
    NEGATIVE_PROMPT: "negative",
    SEED: "seed",
    STEPS: "steps",
    CFG: "CFG",
    SAMPLER: "sampler",
    SCHEDULER: "scheduler",
    DENOISE: "denoise",
    WIDTH: "width",
    HEIGHT: "height",
    CHECKPOINT: "model",
});

// Sampler nodes and the input name each role lives under.
// KSamplerAdvanced has no denoise (it uses start/end steps instead).
const SAMPLER_INPUTS = Object.freeze({
    KSampler: {
        SEED: "seed", STEPS: "steps", CFG: "cfg",
        SAMPLER: "sampler_name", SCHEDULER: "scheduler", DENOISE: "denoise",
    },
    KSamplerAdvanced: {
        SEED: "noise_seed", STEPS: "steps", CFG: "cfg",
        SAMPLER: "sampler_name", SCHEDULER: "scheduler",
    },
});

// Graphs built from these are not a single sampler node, so their settings are
// spread over several nodes (noise, guider, sigmas…) and are not auto-filled.
const UNSUPPORTED_SAMPLERS = Object.freeze(["SamplerCustom", "SamplerCustomAdvanced"]);

// Input names that hold prompt text on text-encode nodes:
// CLIPTextEncode (text), CLIPTextEncodeSDXL (text_g/text_l), CLIPTextEncodeFlux (clip_l/t5xxl).
const TEXT_INPUTS = Object.freeze(["text", "text_g", "text_l", "clip_l", "t5xxl"]);

// When a text input is wired from another node (a string primitive, a prompt
// builder…), the value is written into the first of these on that node.
const STRING_SOURCE_INPUTS = Object.freeze(["text", "string", "value", "prompt"]);

// Inputs on model-loader nodes that hold the model filename.
const MODEL_NAME_INPUTS = Object.freeze(["ckpt_name", "unet_name"]);

// Input names followed when tracing each kind of connection upstream.
const CONDITIONING_INPUTS = Object.freeze(["conditioning", "conditioning_1", "conditioning_2", "conditioning_to", "conditioning_from"]);
const LATENT_INPUTS = Object.freeze(["latent_image", "samples", "latent"]);
// LoRA loaders, ModelSampling*, patches etc. all take the model as "model".
const MODEL_INPUTS = Object.freeze(["model", "model1", "model2"]);

const MAX_TRACE_NODES = 200;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isLink(value) {
    return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isInteger(value[1]);
}

function nodesOf(workflow) {
    return Object.entries(workflow).filter(([, node]) => node && typeof node === "object" && typeof node.class_type === "string");
}

function escapeRegex(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every string value in the workflow whose whole content is a placeholder. */
function collectPlaceholderStrings(workflow) {
    const found = [];
    for (const [, node] of nodesOf(workflow)) {
        for (const value of Object.values(node.inputs ?? {})) {
            if (typeof value !== "string") continue;
            if (/^\{\{[A-Za-z0-9_]+\}\}$/.test(value) || /^%[A-Za-z0-9_]+%$/.test(value)) {
                found.push(value);
            }
        }
    }
    return found;
}

function placeholderPatternsFor(role) {
    return [
        new RegExp(`^\\{\\{${escapeRegex(role)}\\}\\}$`, "i"),
        ...ST_ALIASES[role].map((name) => new RegExp(`^%${escapeRegex(name)}%$`, "i")),
    ];
}

/**
 * Walks upstream from a node through its linked inputs, breadth first, and
 * returns the ids of the nearest nodes that satisfy `match`. Does not walk past
 * a matching node.
 * @param {object} workflow
 * @param {string} startId
 * @param {(node: object, id: string) => boolean} match
 * @param {object} [options]
 * @param {string[]} [options.from] - Inputs of the start node to begin from (default: all links)
 * @param {string[]} [options.via] - Inputs to follow on later nodes (default: all links)
 * @returns {string[]}
 */
function traceUpstream(workflow, startId, match, { from, via } = {}) {
    const results = [];
    const seen = new Set([startId]);
    const queue = [startId];

    while (queue.length > 0 && seen.size <= MAX_TRACE_NODES) {
        const id = queue.shift();
        const node = workflow[id];
        if (!node) continue;

        if (id !== startId && match(node, id)) {
            results.push(id);
            continue;
        }

        for (const [name, value] of Object.entries(node.inputs ?? {})) {
            if (!isLink(value)) continue;
            const allowed = id === startId ? from : via;
            if (allowed && !allowed.includes(name)) continue;
            const next = value[0];
            if (!seen.has(next)) {
                seen.add(next);
                queue.push(next);
            }
        }
    }
    return results;
}

function hasLiteralString(node, names) {
    return names.some((name) => typeof node.inputs?.[name] === "string");
}

function isTextEncoder(node) {
    return TEXT_INPUTS.some((name) => name in (node.inputs ?? {}));
}

function isLatentSource(node) {
    const inputs = node.inputs ?? {};
    return typeof inputs.width === "number" && typeof inputs.height === "number";
}

// ---------------------------------------------------------------------------
// Placeholders
// ---------------------------------------------------------------------------

/**
 * Which roles the workflow already has an explicit placeholder for.
 * @param {object} workflow
 * @returns {{ roles: Set<string>, any: boolean }}
 */
export function findExplicitPlaceholders(workflow) {
    const strings = collectPlaceholderStrings(workflow);
    const roles = new Set();
    for (const role of ROLES) {
        const patterns = placeholderPatternsFor(role);
        if (strings.some((s) => patterns.some((p) => p.test(s)))) roles.add(role);
    }
    return { roles, any: strings.length > 0 };
}

/**
 * Replaces explicit placeholders with values. An input value is replaced only
 * when its whole content is the placeholder, and the replacement keeps the
 * value's JSON type (numbers stay numbers).
 * @param {object} workflow
 * @param {object} values - { [role]: value }
 * @returns {object} A new workflow object
 */
export function fillPlaceholders(workflow, values) {
    const out = structuredClone(workflow);
    const patternsByRole = Object.fromEntries(ROLES.map((role) => [role, placeholderPatternsFor(role)]));

    for (const [, node] of nodesOf(out)) {
        for (const [name, value] of Object.entries(node.inputs ?? {})) {
            if (typeof value !== "string") continue;
            for (const role of ROLES) {
                if (!(role in values)) continue;
                if (patternsByRole[role].some((p) => p.test(value))) {
                    node.inputs[name] = structuredClone(values[role]);
                    break;
                }
            }
        }
    }
    return out;
}

/**
 * Placeholders still present after filling — usually a typo, or a SillyTavern
 * placeholder ComfyInject has no value for (%vae%, %clip_skip%, avatars).
 * @param {object} workflow
 * @returns {string[]} Unique placeholder strings
 */
export function findUnresolvedPlaceholders(workflow) {
    return [...new Set(collectPlaceholderStrings(workflow))];
}

// ---------------------------------------------------------------------------
// Auto-fill
// ---------------------------------------------------------------------------

/**
 * Works out where each value goes in a workflow, without changing it.
 *
 * @param {object} workflow - API-format workflow
 * @param {object} [options]
 * @param {"auto"|"always"|"off"} [options.mode="auto"]
 *   auto   — only when the workflow has no placeholders at all (a plain export)
 *   always — fill every role that has no placeholder of its own
 *   off    — never
 * @returns {{
 *   active: boolean,
 *   reason: string,
 *   bindings: Array<{ role: string, nodeId: string, input: string, classType: string }>,
 *   skipped: Array<{ role: string, reason: string }>,
 *   explicit: string[],
 * }}
 */
export function planAutoFill(workflow, { mode = "auto" } = {}) {
    const explicit = findExplicitPlaceholders(workflow);
    const plan = {
        active: false,
        reason: "",
        bindings: [],
        skipped: [],
        explicit: ROLES.filter((r) => explicit.roles.has(r)),
    };

    if (!workflow || typeof workflow !== "object" || nodesOf(workflow).length === 0) {
        plan.reason = "Not an API-format workflow (no nodes with class_type). Use ComfyUI's \"Export (API)\".";
        return plan;
    }
    if (mode === "off") {
        plan.reason = "No-placeholder workflows are off: only placeholders are filled.";
        return plan;
    }
    if (mode === "auto" && explicit.any) {
        plan.reason = "Workflow has placeholders, so only those are filled.";
        return plan;
    }

    plan.active = true;
    plan.reason = mode === "auto" ? "No placeholders found: filling standard nodes." : "Filling every value without a placeholder.";

    const wanted = ROLES.filter((r) => !explicit.roles.has(r));
    const bind = (role, nodeId, input) => {
        if (!wanted.includes(role)) return;
        plan.bindings.push({ role, nodeId, input, classType: workflow[nodeId].class_type });
    };
    const skip = (role, reason) => {
        if (!wanted.includes(role)) return;
        if (plan.bindings.some((b) => b.role === role)) return;
        if (plan.skipped.some((s) => s.role === role)) return;
        plan.skipped.push({ role, reason });
    };
    const skipAll = (reason) => wanted.forEach((role) => skip(role, reason));

    // --- Find the sampler -------------------------------------------------
    const nodes = nodesOf(workflow);
    const samplers = nodes.filter(([, n]) => n.class_type in SAMPLER_INPUTS).map(([id]) => id);
    const unsupported = nodes.filter(([, n]) => UNSUPPORTED_SAMPLERS.includes(n.class_type));

    if (samplers.length === 0) {
        skipAll(unsupported.length > 0
            ? `${unsupported[0][1].class_type} graphs can't be filled automatically; add placeholders.`
            : "No KSampler / KSamplerAdvanced node found.");
        return plan;
    }

    // With several samplers (e.g. a hires pass), the primary one is the sampler
    // whose latent comes from an empty-latent node rather than from another sampler.
    let primary = samplers[0];
    if (samplers.length > 1) {
        const fromEmpty = samplers.filter((id) => {
            const latent = workflow[id].inputs?.latent_image;
            if (!isLink(latent)) return false;
            const sources = traceUpstream(workflow, id, (n, nid) => isLatentSource(n) || samplers.includes(nid), { from: ["latent_image"], via: LATENT_INPUTS });
            return sources.length > 0 && sources.every((sid) => !samplers.includes(sid));
        });
        if (fromEmpty.length !== 1) {
            skipAll("Several samplers and no single first pass could be identified; add placeholders.");
            return plan;
        }
        primary = fromEmpty[0];
    }

    // --- Sampler settings -------------------------------------------------
    const primaryNode = workflow[primary];
    const inputMap = SAMPLER_INPUTS[primaryNode.class_type];
    for (const role of ["SEED", "STEPS", "CFG", "SAMPLER", "SCHEDULER", "DENOISE"]) {
        const input = inputMap[role];
        if (!input) {
            skip(role, `${primaryNode.class_type} has no ${ROLE_LABELS[role]} input.`);
        } else if (isLink(primaryNode.inputs?.[input])) {
            skip(role, `${primaryNode.class_type} #${primary} takes ${input} from another node.`);
        } else if (input in (primaryNode.inputs ?? {})) {
            bind(role, primary, input);
        } else {
            skip(role, `${primaryNode.class_type} #${primary} has no "${input}" input.`);
        }
    }
    // Later passes get the same seed so retries and LOCK reproduce the whole image.
    // Their other settings (lower denoise, fewer steps) are left as authored.
    for (const id of samplers) {
        if (id === primary) continue;
        const input = SAMPLER_INPUTS[workflow[id].class_type].SEED;
        if (input in (workflow[id].inputs ?? {}) && !isLink(workflow[id].inputs[input])) {
            bind("SEED", id, input);
        }
    }

    // --- Prompts ----------------------------------------------------------
    const encoderFor = (inputName) => {
        if (!isLink(primaryNode.inputs?.[inputName])) return { error: `${primaryNode.class_type} #${primary} has no ${inputName} connection.` };
        // Follow only this polarity: nodes like ControlNetApplyAdvanced carry both
        // positive and negative, and crossing over would find the other prompt.
        const encoders = traceUpstream(workflow, primary, isTextEncoder, {
            from: [inputName],
            via: [inputName, ...CONDITIONING_INPUTS],
        });
        if (encoders.length === 0) return { error: `No text-encode node found on the ${inputName} side.` };
        if (encoders.length > 1) return { error: `The ${inputName} side combines ${encoders.length} text encoders; add a placeholder to the one to use.` };
        return { id: encoders[0] };
    };

    const bindText = (role, encoderId) => {
        const node = workflow[encoderId];
        let bound = false;
        for (const name of TEXT_INPUTS) {
            const value = node.inputs?.[name];
            if (typeof value === "string") {
                bind(role, encoderId, name);
                bound = true;
            } else if (isLink(value)) {
                // Text wired in from another node: write into that node's string input
                const sourceId = value[0];
                const source = workflow[sourceId];
                const field = source && STRING_SOURCE_INPUTS.find((f) => typeof source.inputs?.[f] === "string");
                if (field) {
                    bind(role, sourceId, field);
                    bound = true;
                }
            }
        }
        if (!bound) skip(role, `${node.class_type} #${encoderId} has no editable text input.`);
    };

    const pos = encoderFor("positive");
    const neg = encoderFor("negative");
    if (pos.error) skip("POSITIVE_PROMPT", pos.error);
    if (neg.error) skip("NEGATIVE_PROMPT", neg.error);

    if (pos.id && neg.id && pos.id === neg.id) {
        bindText("POSITIVE_PROMPT", pos.id);
        skip("NEGATIVE_PROMPT", `Positive and negative share text-encode node #${pos.id}; only the prompt is filled.`);
    } else {
        if (pos.id) bindText("POSITIVE_PROMPT", pos.id);
        if (neg.id) bindText("NEGATIVE_PROMPT", neg.id);
    }

    // --- Size -------------------------------------------------------------
    if (isLink(primaryNode.inputs?.latent_image)) {
        const latents = traceUpstream(workflow, primary, isLatentSource, { from: ["latent_image"], via: LATENT_INPUTS });
        if (latents.length === 1) {
            bind("WIDTH", latents[0], "width");
            bind("HEIGHT", latents[0], "height");
        } else {
            const reason = latents.length === 0
                ? "No empty-latent node with width/height feeds the sampler (img2img?)."
                : "More than one latent source feeds the sampler.";
            skip("WIDTH", reason);
            skip("HEIGHT", reason);
        }
    } else {
        skip("WIDTH", "Sampler has no latent_image connection.");
        skip("HEIGHT", "Sampler has no latent_image connection.");
    }

    // --- Model ------------------------------------------------------------
    if (isLink(primaryNode.inputs?.model)) {
        const loaders = traceUpstream(workflow, primary, (n) => hasLiteralString(n, MODEL_NAME_INPUTS), { from: ["model"], via: MODEL_INPUTS });
        if (loaders.length === 1) {
            const input = MODEL_NAME_INPUTS.find((name) => typeof workflow[loaders[0]].inputs[name] === "string");
            bind("CHECKPOINT", loaders[0], input);
        } else {
            skip("CHECKPOINT", loaders.length === 0
                ? "No checkpoint or diffusion-model loader found upstream of the sampler."
                : "More than one model loader feeds the sampler.");
        }
    } else {
        skip("CHECKPOINT", "Sampler has no model connection.");
    }

    // Keep the report in role order
    plan.bindings.sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role));
    plan.skipped.sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role));
    return plan;
}

/**
 * Writes values into the nodes a plan found.
 * @param {object} workflow
 * @param {ReturnType<typeof planAutoFill>} plan
 * @param {object} values - { [role]: value }
 * @returns {object} A new workflow object
 */
export function applyAutoFill(workflow, plan, values) {
    const out = structuredClone(workflow);
    if (!plan.active) return out;
    for (const { role, nodeId, input } of plan.bindings) {
        if (!(role in values)) continue;
        out[nodeId].inputs[input] = structuredClone(values[role]);
    }
    return out;
}

/**
 * Fills a workflow: placeholders first, then auto-fill for the roles without one.
 * @param {object} workflow
 * @param {object} values
 * @param {object} [options]
 * @param {"auto"|"always"|"off"} [options.mode="auto"]
 * @returns {{ workflow: object, plan: ReturnType<typeof planAutoFill>, unresolved: string[] }}
 */
export function bindWorkflow(workflow, values, { mode = "auto" } = {}) {
    const plan = planAutoFill(workflow, { mode });
    const filled = applyAutoFill(fillPlaceholders(workflow, values), plan, values);
    return { workflow: filled, plan, unresolved: findUnresolvedPlaceholders(filled) };
}

/**
 * Human-readable summary of a plan, one entry per line, each with a level so the
 * settings panel can colour lines individually:
 *   ok      — a value will reach the workflow (filled automatically or by placeholder)
 *   caution — a value won't reach the workflow, or nothing will
 *   info    — neutral explanation
 *   error   — the file can't be used at all
 * @param {ReturnType<typeof planAutoFill>} plan
 * @param {object} workflow
 * @returns {Array<{ text: string, level: "ok"|"caution"|"info"|"error" }>}
 */
export function describePlanLines(plan, workflow) {
    const lines = [];
    const notApi = !workflow || typeof workflow !== "object" || nodesOf(workflow).length === 0;

    if (plan.explicit.length > 0) {
        lines.push({ text: `Placeholders: ${plan.explicit.map((r) => ROLE_LABELS[r]).join(", ")}`, level: "ok" });
    }
    if (!plan.active) {
        let level = "info";
        if (notApi) level = "error";
        else if (plan.explicit.length === 0) level = "caution"; // nothing will reach the workflow
        lines.push({ text: plan.reason, level });
        return lines;
    }

    // Group bindings by node: "Fills seed, steps, CFG… → KSampler #82"
    const byNode = new Map();
    for (const b of plan.bindings) {
        const key = b.nodeId;
        if (!byNode.has(key)) byNode.set(key, { classType: b.classType, roles: [] });
        const entry = byNode.get(key);
        const label = ROLE_LABELS[b.role];
        if (!entry.roles.includes(label)) entry.roles.push(label);
    }
    for (const [id, { classType, roles }] of byNode) {
        const title = workflow?.[id]?._meta?.title;
        lines.push({
            text: `Fills ${roles.join(", ")} → ${title && title !== classType ? `${title} (#${id})` : `${classType} #${id}`}`,
            level: "ok",
        });
    }
    const reasons = new Set(plan.skipped.map((s) => s.reason));
    if (plan.bindings.length === 0 && reasons.size === 1) {
        lines.push({ text: `Nothing filled automatically. ${[...reasons][0]}`, level: "caution" });
    } else {
        for (const s of plan.skipped) {
            lines.push({ text: `Not filled: ${ROLE_LABELS[s.role]}. ${s.reason}`, level: "caution" });
        }
    }
    return lines;
}

/**
 * Plain-text version of describePlanLines (used for console logging).
 * @param {ReturnType<typeof planAutoFill>} plan
 * @param {object} workflow
 * @returns {string}
 */
export function describePlan(plan, workflow) {
    return describePlanLines(plan, workflow).map((line) => line.text).join("\n");
}
