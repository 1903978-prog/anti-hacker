# Agents

Follow `EENDIGO_AEOS.md` and `.engineering/aeos.config.json`; the repository's `CLAUDE.md` holds are binding for every agent. State is in `.engineering/`.

## Development and release efficiency

- Optimize total GitHub runner minutes and Neon resource use. Use billed job minutes and Neon activity where available. Elapsed time is a separate measure.
- Develop and run targeted checks locally before marking a draft PR ready. Keep compatible changes together and batch edits before pushes that trigger CI. Assign one test owner for each scope and share the evidence so other agents can reuse it.
- Test affected modules, their relevant dependencies and integration contracts. Reuse successful checks for the exact candidate commit and required scope. Keep broader checks when impact is uncertain or an existing gate requires them.
- Use disposable local PostgreSQL for ordinary database tests where technically appropriate. Use Neon for checks that require it. Avoid unnecessary database wakes, temporary branches and repeat backups. Preserve required snapshots, backups and recovery checks.
- Coordinate one production release for compatible changes where existing controls permit. Keep database mutations, security changes and high-risk infrastructure changes independently verifiable. Use separate evidence or releases when required.
- Assign one focused production acceptance pass per release group, including any independent acceptance already required. Record the live commit, covered functionality and results. Preserve all existing mandatory approval, security, data protection and release controls.
