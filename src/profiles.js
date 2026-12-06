// Profile storage for ComfyInject.
//
// A profile is a named snapshot of the PROFILE_KEYS subset of the live settings.
// The live settings object stays flat and remains the single source of truth that
// comfy.js / dom.js / gallery.js read from — loading a profile just copies its
// values into the live settings. Nothing outside the settings UI needs to know
// profiles exist.
//
// This module is pure data logic (no DOM). The UI lives in ui.js.

import { MODULE_NAME, defaultSettings, PROFILE_KEYS } from "../settings.js";

const MAX_NAME_LENGTH = 64;

function getSettings() {
    return SillyTavern.getContext().extensionSettings[MODULE_NAME];
}

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Deterministic JSON serialisation (object keys sorted) so two snapshots with the
 * same values but different key insertion order compare equal.
 */
function stableStringify(value) {
    if (Array.isArray(value)) {
        return `[${value.map(stableStringify).join(",")}]`;
    }
    if (isPlainObject(value)) {
        const keys = Object.keys(value).sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
    }
    return JSON.stringify(value);
}

/**
 * Brings a stored profile up to the current schema: any key missing from the
 * profile (e.g. added in a later extension version) falls back to the default,
 * and keyed maps (resolutions, shot_tags) gain any new tokens from the defaults
 * while keeping the profile's own values.
 * @param {object} profile
 * @returns {object} A fresh, complete profile object
 */
function normalizeProfile(profile) {
    const out = {};
    for (const key of PROFILE_KEYS) {
        const fallback = defaultSettings[key];
        const stored = profile?.[key];

        if (stored === undefined) {
            out[key] = structuredClone(fallback);
        } else if (isPlainObject(fallback) && isPlainObject(stored)) {
            out[key] = { ...structuredClone(fallback), ...structuredClone(stored) };
        } else {
            out[key] = structuredClone(stored);
        }
    }
    return out;
}

/**
 * Captures the profile-relevant part of the live settings.
 * @returns {object}
 */
function snapshotLive() {
    const settings = getSettings();
    const out = {};
    for (const key of PROFILE_KEYS) {
        out[key] = structuredClone(settings[key]);
    }
    return out;
}

/**
 * Validates and normalises a user-supplied profile name.
 * @param {string|null} raw
 * @returns {{ ok: true, name: string } | { ok: false, error: string }}
 */
export function validateName(raw) {
    const name = String(raw ?? "").trim();
    if (!name) return { ok: false, error: "Profile name can't be empty." };
    if (name.length > MAX_NAME_LENGTH) return { ok: false, error: `Profile name must be ${MAX_NAME_LENGTH} characters or fewer.` };
    // Profiles are stored as keys of a plain object; assigning to "__proto__" would
    // set the prototype instead of creating a key.
    if (name === "__proto__") return { ok: false, error: "That name is reserved." };
    return { ok: true, name };
}

/** @returns {string[]} Profile names, sorted case-insensitively */
export function listProfiles() {
    return Object.keys(getSettings().profiles ?? {}).sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "base" })
    );
}

/** @returns {string} The active profile name, or "" if none */
export function getActiveProfile() {
    const settings = getSettings();
    const name = settings.active_profile;
    // Guard against a dangling reference (e.g. settings.json edited by hand)
    if (name && !settings.profiles?.[name]) {
        settings.active_profile = "";
        return "";
    }
    return name || "";
}

/** @param {string} name */
export function profileExists(name) {
    return Object.prototype.hasOwnProperty.call(getSettings().profiles ?? {}, name);
}

/**
 * Whether the live settings differ from the active profile.
 * Always false when no profile is active.
 * @returns {boolean}
 */
export function isDirty() {
    const active = getActiveProfile();
    if (!active) return false;
    // Normalise both sides so schema gaps (e.g. a token added in a newer version
    // that one side lacks) don't register as a user change.
    const stored = normalizeProfile(getSettings().profiles[active]);
    const live = normalizeProfile(snapshotLive());
    return stableStringify(stored) !== stableStringify(live);
}

/**
 * Copies a profile into the live settings and marks it active.
 * Caller is responsible for persisting and re-rendering.
 * @param {string} name
 */
export function loadProfile(name) {
    const settings = getSettings();
    if (!profileExists(name)) throw new Error(`Profile "${name}" does not exist`);

    const profile = normalizeProfile(settings.profiles[name]);
    for (const key of PROFILE_KEYS) {
        settings[key] = profile[key];
    }
    settings.active_profile = name;
}

/**
 * Saves the live settings under a name (creating or overwriting) and marks it active.
 * @param {string} name - Must already be validated
 */
export function saveProfile(name) {
    const settings = getSettings();
    if (!isPlainObject(settings.profiles)) settings.profiles = {};
    settings.profiles[name] = snapshotLive();
    settings.active_profile = name;
}

/**
 * Renames a profile. Keeps it active if it was active.
 * @param {string} oldName
 * @param {string} newName - Must already be validated and not collide
 */
export function renameProfile(oldName, newName) {
    const settings = getSettings();
    if (!profileExists(oldName)) throw new Error(`Profile "${oldName}" does not exist`);
    if (oldName === newName) return;
    if (profileExists(newName)) throw new Error(`Profile "${newName}" already exists`);

    settings.profiles[newName] = settings.profiles[oldName];
    delete settings.profiles[oldName];
    if (settings.active_profile === oldName) settings.active_profile = newName;
}

/**
 * Deletes a profile. The live settings are left untouched; if it was the active
 * profile, the UI simply drops back to "no profile".
 * @param {string} name
 */
export function deleteProfile(name) {
    const settings = getSettings();
    delete settings.profiles[name];
    if (settings.active_profile === name) settings.active_profile = "";
}

/**
 * Detaches the live settings from any profile without changing them.
 */
export function clearActiveProfile() {
    getSettings().active_profile = "";
}
