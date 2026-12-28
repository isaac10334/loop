We’ve released the [Loop Kit 0.3.0 Windows preview](https://github.com/isaac10334/loop/releases/tag/v0.3.0), updated the Rust and TypeScript libraries, and opened the first public Registry on Loop Cloud. You can browse it today without an account.

In [0.2.0](./loop-kit-0-2-0.md), we showed how an app could swap one implementation of a service for another. We’d bundled both with the app. This cycle we worked on what happens when the replacement comes from somebody else. How do you check what you’re getting? And how do you try it without changing the version you already rely on?

## Loop Cloud alpha

The [Registry](https://registry.loopkit.duckdns.org:8443/api/v1/featured-kits) holds two versions of our first kit, `kit-workshop`. Each includes a small app and three implementations of the same service, written for Rust, JavaScript and WebAssembly. The app stays the same across releases. Two of its dependencies change.

To see what that means for an update, open [Marketplace](https://isaac10334.github.io/loop/marketplace/), expand **Provider kits** and choose **Browse Loop Cloud alpha**. Select 1.0.0, copy its manifest SHA-256 into the expected hash field, then select 1.1.0. The browser refuses the download. The kit still has the right name and offers the same interface, but its contents have changed.

Clear the field and select 1.1.0 again. Marketplace checks the download against a hash we ship with the site, separately from the Registry. That tells you which files you have. It can’t tell you whether you should run them. Both kits include native Windows x64 code, so review the source and dependencies first.

The public alpha is read-only. We’re curating the catalog ourselves while we work out how to open publishing to more people. Builds still run on your machine.

## Trying an update without losing a working setup

Suppose you’re developing a desktop app and need a known working version for a demo. With the [Windows CLI](../../../docs/public/cli.md), you can preview the exact Components and permissions for that launch, then save your approval under a name. `loop run --named NAME` reuses that approval offline.

You can keep the window open and try a replacement Component in a separately approved `loop profile develop` session. The replacement has to use the same bindings and a compatible state format. Trying it there doesn’t change what you approved for the demo.

## What to upgrade

The libraries have their own version numbers. If you’re upgrading from 0.2.0, you won’t find a matching 0.3.0 for every package.

For Rust applications, `loop-host` 0.3.0 works with `loop-core` 0.2.0. You can check a workspace plan with `loop-core` without opening files or launching processes. If you want your app to run the tasks, you can embed the same executor the CLI uses and decide which tools it may call. New desktop projects use the updated host. Existing projects keep their current version.

For TypeScript, we published `@loop-kit/host-browser` 0.3.0 and `@loop-kit/ui` 0.2.0. The `@loop-kit/host`, `@loop-kit/capabilities` and `@loop-kit/component-polyengine` packages are now at 0.1.3. You can use the browser SDK without installing the Windows CLI.

The [installation guide](../../../docs/public/installation.md) lists the published versions and download options. Before upgrading, back up your project, lockfiles, checkpoints and any local registry data. Review your tool and launch approvals again after replacing binaries.
