# Grounded headlines and sharing previews

Historical editorial review recorded on 2026-11-17 for 오늘의 온도, a Korean news explainer blog.
Current prompt rules live in `prompts/trend-article.md` (with `promptVersion` hashed
automatically in `automation/model.ts`). They apply to future trend generations and explicit
refreshes; existing published posts are not rewritten automatically.

## Adopted

- Put the specific subject early, followed by the supported development.
  This helps readers identify the story while preserving the existing
  one-story rule. An ambiguous trend keyword need not appear verbatim.
- Keep the existing soft target of at most 40 Korean characters. Preserve
  meaningful names and qualifications instead of truncating them. English
  character counts are not Korean display-width guarantees.
- Use numbers only when they explain the story, with units and necessary
  period or comparison. Numerical specificity must preserve meaning.
- Make the description work as a standalone sharing preview: subject and
  main fact first, then one useful detail covered in the body. Preserve
  qualifications and avoid repeating the title or requesting engagement.
- Use reader questions for H2s when sources answer them, with the answer
  immediately below and supporting detail after it. Factual headings remain
  appropriate. This is a reading aid, not a rich-result technique.

These are editorial instructions rather than a new factuality guarantee.
The existing source, evidence, link and public-content validation still applies.
The description already becomes the WordPress excerpt, meta description and
Open Graph description; the article title already supplies `og:title` and the
`Article` headline. No parallel metadata field or distribution service is needed.

## Open-source review and attribution

The actual files below were read, including each available root `LICENSE`.
Paths use the upstream names at the pinned revision; some skills were renamed
from `social-content` to `social` and `schema-markup` to `schema`.
The prompt adapts principles in original wording; no scripts or dependencies
are imported. MIT notices are retained in `docs/licenses/marketing-skills.txt`.

- [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills/tree/1f837447b20bb6f0e72d87b80ece1c221c362c7d):
  MIT, Copyright 2025 Corey Haines.
  Read `skills/copywriting/SKILL.md`, `skills/seo-audit/SKILL.md`,
  `skills/seo-audit/references/title-tags.md`, `skills/social/SKILL.md`,
  `skills/schema/SKILL.md` and `LICENSE`.
  Adapt clarity, supportable specificity, subject-first titles and self-contained
  previews. Existing metadata covers the useful schema advice.
- [kostja94/marketing-skills](https://github.com/kostja94/marketing-skills/tree/ac823a127782355339f21aef6c87f1ccff751c84):
  MIT, Copyright 2025 kostja94.
  Read `skills/content/copywriting/SKILL.md`, `skills/content/article/SKILL.md`,
  `skills/seo/on-page/title/SKILL.md`, `skills/seo/on-page/description/SKILL.md`
  and `LICENSE`.
  Adapt natural keyword placement, locale-aware length guidance, distinct
  descriptions and question/answer/evidence ordering.
- [alirezarezvani/claude-skills](https://github.com/alirezarezvani/claude-skills/tree/085eedb2a6e98c0e1d2d7a40341cdbd59bc75e7b):
  MIT, Copyright 2025 Alireza Rezvani.
  Read `marketing-skill/skills/copywriting/scripts/headline_scorer.py`,
  `marketing-skill/skills/social-content/SKILL.md`,
  `marketing-skill/skills/schema-markup/SKILL.md` and `LICENSE`.
  Reviewed but not reused. The scorer rewards English power words and emotional
  triggers; schema recommendations include obsolete FAQ rich-result advice.
- [chloehan-ai/viral-hook-title-generator](https://github.com/chloehan-ai/viral-hook-title-generator/tree/650542a1fde1e2c6b93f838fbf4548fd08a326e9):
  no license found. Read `skill.md` and `README.md`; checked the repository tree
  for a license. No reuse. Public availability is not permission; mystery framing,
  FOMO and unfinished information also conflict with this blog's factual previews.

## Rejected or unnecessary

- Power-word scores, emotional triggers, curiosity gaps, forced urgency,
  manufactured first-person experience and engagement bait conflict with
  grounded news. Unsupported CTR percentages in marketing skills are not
  evidence of improvement for this blog.
- No deterministic headline checker was added. The core schema already
  bounds titles and descriptions. A mandatory 40-character ceiling would
  reject meaningful qualifications; exact keyword matching would misread
  ambiguous trends and Korean wording. Neither proves a useful headline.
  Tests should not pin editorial prose or imply that fixture output measures
  a live model's writing quality.
- No mandatory FAQ block or `FAQPage` markup. Google's FAQ rich results
  stopped appearing on **2026-05-07**; documentation was removed on
  **2026-06-15**. The old government/health exception is also obsolete.
- No separate social title. The same accurate story identity works in the
  heading, search and sharing preview; there is no measured need for a
  second title contract.
- No generated internal links. `validateArticle` permits only cited source
  URLs, and the generation request provides no catalog of published articles
  with verified relevance. Inventing URLs or relaxing provenance to insert
  links would undermine the pipeline. Existing navigation and the share bar
  remain the distribution surfaces.
- No new structured data, IndexNow implementation or image generator:
  these already exist. No social posting, paid promotion or cluster changes.

## Primary guidance checked

- [Google title links](https://developers.google.com/search/docs/appearance/title-link):
  descriptive and concise titles; truncation depends on display width.
- [Google snippets](https://developers.google.com/search/docs/appearance/snippet):
  page-specific descriptions are candidates, not guaranteed displayed text.
- [Google Discover](https://developers.google.com/search/docs/appearance/google-discover):
  represent the content accurately; avoid misleading previews, withheld
  essential information and sensationalism. Eligibility does not guarantee traffic.
- [Google documentation updates](https://developers.google.com/search/updates):
  May 8 and June 15, 2026 entries confirm FAQ feature retirement.
- [Google helpful content](https://developers.google.com/search/docs/fundamentals/creating-helpful-content)
  and [spam policies](https://developers.google.com/search/docs/essentials/spam-policies):
  automation does not justify low-value content or fabricated original insight.
- [Naver content guidance](https://searchadvisor.naver.com/guide/content-basic):
  concise, accurate subjects and descriptions; meaningful structure and no
  unrelated popular keywords.
- [Naver title and description handling](https://searchadvisor.naver.com/guide/faq-serpedit):
  the engine may choose between page and Open Graph metadata.

No Daum-specific ranking or Korean portal CTR guarantee is inferred from
English marketing formulas. Changes should be evaluated with actual Search
Console and site analytics after an operator deploys them, comparing similar
queries and positions; this local change does not claim a measured traffic lift.
