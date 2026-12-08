// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Names for new session handles (Curtis, 2026-12-08: "more memorable random
 * names, or better yet one that maybe has something to do with what they are
 * doing"). The handle is still `<parent>-<name>`, so the parent stays visible.
 *
 * The name comes from, in order: the join's `name`, else its `role` (the first
 * two words that say something, so "fixing Safari export in web-app" gives
 * `safari-export`), and a word from the animal list is added when that name is
 * taken; with neither, a random adjective and animal (`amber-otter`). A name is
 * chosen once, when the handle is made, and kept: mentions, task assignees and
 * history name the handle, so it is never renamed.
 */

/** 64 short adjectives: a random byte's low six bits pick one evenly. */
export const ADJECTIVES: readonly string[] = [
  "amber", "azure", "bold", "brave", "bright", "brisk", "calm", "clever",
  "coral", "cosmic", "cozy", "crisp", "dapper", "deft", "eager", "early",
  "fancy", "fleet", "frank", "fresh", "fuzzy", "gentle", "glad", "golden",
  "grand", "happy", "hardy", "humble", "jolly", "keen", "kind", "lively",
  "lucky", "lunar", "mellow", "merry", "mighty", "misty", "modest", "noble",
  "olive", "plucky", "polar", "proud", "quick", "quiet", "rapid", "ruby",
  "rustic", "sage", "silver", "snowy", "solar", "spry", "steady", "sunny",
  "swift", "tidy", "true", "vivid", "warm", "wise", "witty", "zesty",
];

/** 64 short animals. */
export const ANIMALS: readonly string[] = [
  "badger", "beaver", "bison", "camel", "crane", "crow", "dingo", "eagle",
  "egret", "ferret", "finch", "fox", "gecko", "gibbon", "goose", "gull",
  "hare", "hawk", "heron", "hippo", "ibis", "impala", "jackal", "kiwi",
  "koala", "lemur", "llama", "lynx", "magpie", "marten", "mink", "mole",
  "moose", "newt", "okapi", "orca", "osprey", "otter", "owl", "panda",
  "parrot", "pika", "plover", "possum", "puffin", "quail", "raven", "rhino",
  "robin", "salmon", "seal", "shrew", "sloth", "stoat", "swan", "tapir",
  "tiger", "toad", "trout", "walrus", "whale", "wombat", "wren", "yak",
];

/** Words a role uses that say nothing about which work it is. */
const FILLER = new Set(
  (
    "a about across add adding adds after agent an and any as at be being build building builds " +
    "by check checking do doing fix fixes fixing for from help helping i implement implementing in " +
    "into is issue it its look looking make making my new no not now of on or our pr pull " +
    "request review reviewing session some task tasks that the this to up update updating via " +
    "we with work working writes write writing yet"
  ).split(" "),
);

/** Longest piece taken from one word of a role, so one long word does not crowd out the next. */
const MAX_WORD = 12;

/**
 * A handle-safe name from free text, at most `budget` characters: lowercase
 * letters, digits and single hyphens; with `pickWords`, only the first two
 * words that are not filler or bare numbers. Empty when nothing is left.
 */
export function slugOf(text: string, budget: number, pickWords: boolean): string {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .map((w) => w.replace(/-+/g, "-").replace(/^-|-$/g, ""))
    .filter((w) => w.length > 0);
  const kept = pickWords
    ? words.filter((w) => !FILLER.has(w) && !/^[0-9-]+$/.test(w)).slice(0, 2).map((w) => w.slice(0, MAX_WORD))
    : words;
  return trimTo(kept.join("-"), budget);
}

function trimTo(s: string, budget: number): string {
  return s.slice(0, Math.max(0, budget)).replace(/-+$/, "");
}

/** `base-word`, cutting `base` (never `word`) to fit in `budget`. */
export function withWord(base: string, word: string, budget: number): string {
  const room = budget - word.length - 1;
  const head = trimTo(base, room);
  return head.length > 0 ? `${head}-${word}` : word.slice(0, budget);
}

/**
 * The names to try, in order, for a new handle under a parent, given at most
 * `budget` characters after `<parent>-`. `random(n)` gives n random bytes.
 * Empty when the budget is too small for a word name (the caller then uses
 * random letters).
 */
export function nameCandidates(
  hint: { name?: string | undefined; role?: string | undefined },
  budget: number,
  tries: number,
  random: (n: number) => Uint8Array,
): string[] {
  if (budget < 4) return [];
  // Only animals that fit whole, so a tight budget never gets a cut word ("hero" for heron).
  const room = (base: string) => (base.length > 0 ? Math.max(3, budget - 2) : budget);
  const animalFor = (base: string, b: number) => {
    const fit = ANIMALS.filter((w) => w.length <= room(base));
    return (fit.length > 0 ? fit[b % fit.length] : ANIMALS[b & 63]) as string;
  };
  const adjective = (b: number) => ADJECTIVES[b & 63] as string;
  const fromName = hint.name !== undefined ? slugOf(hint.name, budget, false) : "";
  const base = fromName.length > 0 ? fromName : hint.role !== undefined ? slugOf(hint.role, budget, true) : "";
  const out: string[] = [];
  if (base.length > 0) out.push(base);
  while (out.length < tries) {
    const [a = 0, b = 0] = random(2);
    out.push(base.length > 0 ? withWord(base, animalFor(base, b), budget) : withWord(adjective(a), animalFor("", b), budget));
  }
  return out;
}
