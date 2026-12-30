// Adjective + animal pairs. Generated names are friendly and memorable; the
// pool is intentionally large so collisions inside a single project are rare.
const ADJECTIVES = [
  "amber", "brisk", "cosmic", "dusky", "eager", "feisty", "glacial", "honey",
  "icy", "jolly", "keen", "lanky", "mossy", "nimble", "opal", "plucky",
  "quartz", "rusty", "silky", "tangy", "umber", "velvet", "wispy", "zesty",
  "balmy", "chalky", "drifting", "earnest", "fizzy", "gentle", "hushed", "iridescent",
  "jagged", "kindly", "loamy", "minty", "noble", "ochre", "pearly", "quiet",
  "ruddy", "snowy", "twilight", "ultra", "vivid", "wandering", "youthful",
  "zealous", "ashen", "bouncy", "crisp", "dappled", "ember", "frosted",
  "gilded", "hazy", "inky", "jaunty", "knotty", "luminous", "moonlit",
  "neon", "ornate", "pensive", "queasy", "radiant", "squishy", "tender",
  "uneven", "vaporous", "wistful", "yeasty", "zigzag",
];

const ANIMALS = [
  "narwhal", "otter", "ferret", "axolotl", "tapir", "puffin", "okapi", "lemur",
  "ibex", "wombat", "manatee", "pangolin", "quokka", "capybara", "marmot", "fennec",
  "kiwi", "tanuki", "mongoose", "hedgehog", "raccoon", "porcupine", "platypus",
  "armadillo", "alpaca", "caracal", "civet", "dingo", "echidna", "gerbil",
  "heron", "jackal", "koala", "lynx", "magpie", "newt", "ocelot", "panda",
  "pelican", "quail", "robin", "salamander", "tarsier", "uakari", "vole",
  "walrus", "xerus", "yak", "zebra", "badger", "cuttlefish", "dolphin",
  "egret", "falcon", "gecko", "hare", "iguana", "jellyfish", "kingfisher",
  "loris", "moth", "narwhal", "owl", "puma", "ray", "skunk", "toucan",
];

/** Every adjective-animal pair, without duplicates. */
export function allPlainCodenames(): string[] {
  return [
    ...new Set(ADJECTIVES.flatMap((adjective) => ANIMALS.map((animal) => `${adjective}-${animal}`))),
  ];
}

/**
 * Generate a codename like `squishy-narwhal`. Caller is responsible for
 * checking uniqueness within a project and retrying — this is purely a
 * random-pair function.
 *
 * There are fewer than 5,000 pairs, so a long-lived project can use them all.
 * `numbered` adds a random number (`squishy-narwhal-48213`) for that case.
 */
export function generateCodename(opts: { numbered?: boolean } = {}): string {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)]!;
  const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)]!;
  const pair = `${adj}-${animal}`;
  return opts.numbered ? `${pair}-${1_000 + Math.floor(Math.random() * 999_000)}` : pair;
}
