# Frontend / UI minimum standard

The gate enforces tokens mechanically (F001-F004). The rest is your checklist.

1. Tokens only. Colors, spacing, type sizes, radius and shadows come from the token files in `qa.config.json` (`design.tokenFiles`). No hex, rgb, hsl, inline `style`, or arbitrary `[12px]` values.
2. Reuse before creating. Search existing components first (`design.componentDirs`). Do not rebuild buttons, inputs, modals or cards.
3. Every data view has four states: loading, empty, error, success. A screen that only works on the happy path is unfinished.
4. Accessibility floor: semantic elements, visible focus, labels on inputs, alt text, keyboard operable, no color-only meaning, contrast through approved tokens.
5. Responsive: verify at 360, 768 and 1280 px widths. No horizontal scroll, no overlapping or clipped elements, touch targets at least 44 px.
6. Do not change backend behavior from the UI. If the API contract looks wrong, stop and report.
7. Text is not hardcoded if the project uses i18n.
8. Run the profile's `a11y` and `viewport` commands if the config defines them.

Done when: `check --run` passes and all four states render at the three widths.
