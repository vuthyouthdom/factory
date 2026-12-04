---
name: factory-design
description: Design lane of the local factory pipeline — frontend UI heuristics, anti-slop invariants, typography, spacing, touch targets, defensive UI states, motion/tactility craft, and critique/init workflows for web interfaces.
---

# Factory Design — UI Heuristics, Anti-Slop & Motion Craft

Framework-agnostic frontend design and interaction reference for web UI tasks. Any repo-local `DESIGN.md` always takes precedence for brand colors, typography, radii, and density.

---

## 1. Anti-Slop Invariants (Eliminating AI Clichés)

1. **No Gratuitous Gradients:** Never use decorative gradient filler as background noise. Use solid surfaces with subtle tinting (`bg-muted/50`).
2. **No Nested Cards:** Never place a rounded bordered card inside another card. Group child elements with spatial proximity, typography, or subtle background contrast instead of adding another border.
3. **No Decorative Icon Spam:** Do not attach icons to every list item, table column header, or button. Icons must clarify meaning or indicate navigation/action, not decorate empty space.
4. **No Center-Aligned Body Copy:** Center alignment is strictly for short titles/badges (< 3 words) and empty states. Multi-line descriptions and body text must always be left-aligned.
5. **No AI Dashboard Fluff:** Never generate vanity metric cards unless backed by actual business logic and data models.

---

## 2. Typography & Legibility

1. **Type Scale Rhythm:** Maintain a strict scale (respecting `DESIGN.md` where defined):
   - Page Titles: `text-2xl` or `text-3xl` (`font-bold tracking-tight`)
   - Section Headers: `text-lg` or `text-xl` (`font-semibold tracking-tight`)
   - Body Copy: `text-sm` or `text-base` (`font-normal leading-relaxed text-foreground`)
   - Microcopy/Meta: `text-xs` (`text-muted-foreground font-medium`)
2. **Measure (Line Length):** Constrain reading lines to 45–75 characters (`max-w-prose` or `max-w-xl`). Never let text stretch across full-width desktop monitors.
3. **Contrast Floor (WCAG AA):**
   - Standard body text: Minimum **4.5:1** contrast ratio against its background.
   - Large text (>= 18pt / 24px bold) & UI icons: Minimum **3.0:1** contrast ratio.
   - Never use muted low-contrast colors for critical status text or form labels.

---

## 3. Layout, Spacing & Optical Rhythm

1. **Strict 4px/8px Spatial Scale:** Use consistent design/spacing tokens (`8px`, `16px`, `24px`) rather than arbitrary one-off pixel values.
2. **Proximity Over Borders:** Related items (label + input) sit closer than unrelated groups. Let whitespace do the work before reaching for dividers or extra borders.
3. **Scanability:** Key metrics and critical actions sit on the primary F-pattern optical scanning path (top-left to bottom-right).

---

## 4. Affordances & Touch Targets

1. **44x44px Minimum Touch Floor:** Interactive controls (buttons, icon links, tabs) must offer at least 44x44px of tappable area on coarse pointers (or hit-area expansion without breaking desktop density).
2. **Input Height:** Form inputs must be comfortably sized (>= 40px height) to prevent clumsy mobile typing.
3. **Explicit Focus & Active States:** All interactive controls must support visible keyboard navigation (`focus-visible` ring + outline).

---

## 5. Defensive UI (The 4 Mandatory States)

Every dynamic data surface must implement 4 distinct states:
1. **Loading State:** Skeleton structure matching the exact size/layout of target content. No full-screen generic spinners.
2. **Empty State:** Distinct icon, plain-language description explaining why it is empty, and a primary action button to get started.
3. **Error State:** Descriptive failure explanation with a direct retry button.
4. **Overflow State:** Truncate dynamic data gracefully (`truncate` / ellipsis) and provide tooltips/title attributes so full content is accessible.

---

## 6. Motion, Tactility & Interaction Craft

1. **Instant Pointer-Down Feedback:** Interactive controls respond immediately on press with zero artificial input/click delays.
2. **Compositor-Only & Interruptible Motion:** Animate only `transform` and `opacity` (never layout properties like `width`, `height`, `top`, `left`, or `margin`). Prefer critically damped curves for drawers/dialogs/popovers.
3. **Origin & Same-Path Consistency:** Popovers, dropdowns, and tooltips scale from their trigger (`transform-origin`), and drawers/sheets exit along the exact edge they entered.
4. **Reduced Motion:** Respect `@media (prefers-reduced-motion: reduce)` (`motion-reduce:transition-none` / fast opacity cross-fade instead of slides or springs).
5. **Agency & Wayfinding Restraint:** Reserve confirmation dialogs strictly for destructive or irreversible actions; validate fields inline rather than only on submit; use specific action/nav labels.

---

## 7. UI Triggers

- **`init`:** Inspect existing pages and theme CSS, clarify brand/audience if unspecified, and generate/update `DESIGN.md` with active project tokens.
- **`critique <path>`:** Audit the target component across Hierarchy & Rhythm, Anti-Slop, Typography, Affordances, Defensive States, and Motion Craft, returning a numbered punchlist of concrete diffs.
