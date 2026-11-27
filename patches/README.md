# Dependency setup

The package uses a patch for `@lezer/common` 1.5.7. Apply it at your application root when installing with Bun.

Copy the patch from the installed package:

```sh
mkdir -p patches
cp node_modules/codemirror-lang-scala/patches/@lezer%2Fcommon@1.5.7.patch patches/
```

Add these entries to your application's `package.json`:

```json
{
  "overrides": { "@lezer/common": "1.5.7" },
  "patchedDependencies": {
    "@lezer/common@1.5.7": "patches/@lezer%2Fcommon@1.5.7.patch"
  }
}
```

Run `bun install` to apply the patch. Dependency patches must be configured in each consuming application. The library's configuration applies only to this repository.
