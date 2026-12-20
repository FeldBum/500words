// Themes used to match pieces with niche publications. Writers tag their own
// pieces; an optional AI read can suggest tags (it never writes or edits).
export const THEMES: Record<string, { label: string; about: string }> = {
  jewish: { label: "Jewish", about: "Jewish life, history, culture, family or religion" },
  faith: { label: "Faith & spirit", about: "Faith, religion and spirituality in any tradition" },
  family: { label: "Family & parenting", about: "Family, parenting, marriage and home life" },
  love: { label: "Love & relationships", about: "Love, romance, friendship and relationships" },
  grief: { label: "Grief & loss", about: "Grief, death, loss and mourning" },
  health: { label: "Health & medicine", about: "Illness, medicine, the body and caregiving" },
  disability: { label: "Disability", about: "Disability and chronic illness as lived experience" },
  aging: { label: "Aging", about: "Aging, later life and looking back" },
  childhood: { label: "Childhood", about: "Childhood, adolescence and coming of age" },
  women: { label: "Women's lives", about: "Women's lives and experience" },
  lgbtq: { label: "LGBTQ+", about: "LGBTQ+ lives and experience" },
  nature: { label: "Nature & environment", about: "Nature, animals, landscape, environment and climate" },
  place: { label: "Place & travel", about: "Travel, home towns and a strong sense of place" },
  food: { label: "Food", about: "Food, cooking and eating" },
  work: { label: "Work & money", about: "Work, money, class and labor" },
  politics: { label: "Politics & society", about: "Politics, justice, current events and social issues" },
  history: { label: "History", about: "History and historical settings" },
  military: { label: "Military & war", about: "Military service, war and veterans" },
  humor: { label: "Humor", about: "Humor, comedy and satire" },
  scifi: { label: "Science fiction", about: "Science fiction" },
  fantasy: { label: "Fantasy", about: "Fantasy and the fantastical" },
  horror: { label: "Horror", about: "Horror, dread and the uncanny" },
  mystery: { label: "Mystery & crime", about: "Mystery, crime and suspense" },
};

export const THEME_KEYS = Object.keys(THEMES);
export const isTheme = (k: unknown): k is string => typeof k === "string" && Object.prototype.hasOwnProperty.call(THEMES, k);

// Submission genres. A piece's project type maps onto one or more of these.
export const GENRES = ["fiction", "flash", "nonfiction", "article", "poetry"] as const;
export type Genre = (typeof GENRES)[number];
