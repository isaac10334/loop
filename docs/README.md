# Loop documentation

For application development, start with the [public overview](public/overview.md),
[Rust and TypeScript quickstart](public/quickstart.md), [installation](public/installation.md)
and [support catalog](public/support.md). Check installation for published versions;
the API references describe this source tree.

The index below is for contributors and internal engineering. Package READMEs and
TSDoc describe source APIs; specifications describe proposed obligations. The
[guide list](../site/content.ts), [post list](../site/blog/posts.ts) and
[site destinations](../site/destinations.ts) define what the build can publish.
Internal Markdown stays out of the pages, search, feeds and agent exports.

To review a site change, run `bun run docs:build`, `bun test site` and
`bun run docs:serve`. Open `http://127.0.0.1:3098/loop/` to test the Pages prefix.
See [writing a post](../site/blog/README.md) and [the optical press](../site/press/README.md)
for the publication checks, artwork recipes and division between Loop and the browser.

| Need | Read |
| --- | --- |
| Understand graph objects, variants and fork updates | [Workspace engine](../specs/derived-workspace-and-meta-graph.md), [implemented boundaries](../ARCHITECTURE.md#workspace-engine) |
| Try a working package/editor | [Workbench](../examples/workbench/README.md), [Portable development](portable-development.md), [WIT editor example](../examples/wit-editor/README.md) |
| Use the current CLI | [CLI commands and workflow](cli.md), [Windows setup](../crates/loop-cli/WINDOWS.md) |
| Reproduce native execution | [Windows desktop proof](windows-desktop-proof.md) |
| Implement the next slice | [Development alpha](development-alpha/README.md), [specifications](../specs/README.md) |
| Understand source-build host kits, providers and acceptance limits | [System guide](host-kits.md), [Rust/Electrobun backends](reference/desktop-hosts.md), [contract](../specs/host-kits.md), [project/help proposals](../specs/host-kits-examples.md) |
| Review host-kit evidence and agent skill delivery | [November audit](development-alpha/host-kits-evidence.md), [skill contract](../specs/host-kits.md#8-repo-skill-and-optional-data-driven-installation) |
| Understand runtime terms and limits | [Runtime reference](reference/runtime.md) |
| Run cheat-resistant oracle verification | [Oracle verification reference](reference/oracle-verification.md) |
| Understand accounts and distribution | [Identity and distribution](reference/identity-and-distribution.md) |
| Find and maintain repository knowledge | [Knowledge map](../knowledge/README.md), [generated catalog](../knowledge/_index.md), [maintenance operations](reference/knowledge.md) |
| Develop with agents: knowledge owners, issues, worktrees, PRs and approvals | [Agent development workflow](reference/agent-workflow.md);  |
| Check package/layer ownership | [Architecture](../ARCHITECTURE.md), [local evidence ledger](../ENGINEERING_PLAN.md) |
| Understand long-term direction (distributed OCap, compute, Loop Cloud, Loop Harness) | [Vision and north star](../VISION.md) (directional intent, not current support claims) |
| Prepare releases | [Release workflow](../RELEASING.md) |

Dates on evidence pages identify those runs. They do not establish acceptance of
later edits. Keep actual results in the existing engineering ledgers and link the
receipts. Record unresolved decisions in the root `QUESTIONS.md`.

The alpha guide routes runtime/development gates and the supporting host-kit
contracts through the specification index. Its former runtime,
local-development, cloud-and-identity and repo-and-agent-map pages were merged
into those owner specifications and the two references above.
