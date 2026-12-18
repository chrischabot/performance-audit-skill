"use strict";

/**
 * Decides from a path alone whether a file is reviewed, low priority, or skipped.
 * @type {readonly (readonly [reason: string, pattern: RegExp])[]}
 */
const SKIP_RULES = [
  [
    "lockfile",
    /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|pdm\.lock|flake\.lock|mix\.lock|packages\.lock\.json|gradle\.lockfile|pubspec\.lock|Podfile\.lock)$/,
  ],
  ["vendored", /(^|\/)(vendor|vendors|node_modules|third_party|third-party|thirdparty|bower_components)\/|^external\//],
  [
    "generated",
    /(\.min\.(js|css)|\.map|\.pb\.go|_pb2(_grpc)?\.py|\.pb\.(cc|h)|\.generated\.[a-z]+|\.g\.dart|\.snap)$|(^|\/)(__snapshots__|__generated__|generated|dist|\.yarn)\//,
  ],
  [
    "binary",
    /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|woff2?|ttf|otf|eot|mp[34]|mov|avi|wav|ogg|zip|gz|tgz|bz2|xz|7z|jar|war|class|so|dylib|dll|exe|bin|wasm|pyc|o|a|keystore|jks)$/i,
  ],
  ["translation", /\.(po|pot|xlf|xliff|resx)$/i],
];

const TEST_DIR =
  /(^|\/)(tests?|__tests__|testing|testdata|test-data|fixtures|e2e|integration-tests?|test-fixtures|testsuite|src\/test)(\/|$)/i;

const SPEC_DIR = /(^|\/)specs?\//i;

const SPEC_DATA = /\.(ya?ml|json|proto|graphql|wsdl|xsd)$/i;

const TEST_FILE = new RegExp(
  "(_test\\.(go|py|rb|rs|exs?|c|cc|cpp|dart)|_spec\\.rb|\\.(test|spec)\\.[cm]?[jt]sx?|(^|/)test_[^/]+\\.py|(^|/)conftest\\.py" +
    "|Tests?\\.(java|kt|kts|scala|groovy|php|cs|swift|cc|cpp|cxx|mm)|Spec\\.(kt|scala|groovy|php)|Suite\\.(java|kt|scala)|[a-z0-9]IT\\.(java|kt))$",
);

const DOC_DIR = /^(docs?|documentation)\/|(^|\/)(changelog\.d|\.changeset|\.changes|releasenotes|src\/changes)\//i;

const DOC_FILE = new RegExp(
  "(^|/)(CHANGELOG|CHANGES|HISTORY|NEWS|RELEASE[-_ ]?NOTES|UPGRADING|AUTHORS|CONTRIBUTORS|LICEN[SC]E|NOTICE|COPYING)([-_.][^/]*)?$" +
    "|(^|/)([Cc]hange[Ll]og|[Cc]hanges|[Hh]istory|[Nn]ews|[Aa]uthors|[Cc]ontributors|[Ll]icen[sc]e|[Nn]otice|[Cc]opying)$" +
    "|\\.(md|mdx|markdown|rst|adoc|txt)$",
);

// Build, bundler, runtime, schema, and pipeline files that materially affect performance or footprint.
const ALWAYS_REVIEW =
  /(^|\/)(Cargo\.toml$|package\.json$|tsconfig(\.[^/]+)?\.json$|wrangler(\.[^/]+)?\.(toml|jsonc?)$|(next|vite|webpack|rollup|esbuild)\.config\.[cm]?[jt]s$|schema\.prisma$|CMakeLists\.txt$|Dockerfile(\.[^/]+)?$|Containerfile(\.[^/]+)?$|nginx\.conf$|envoy[^/]*\.(ya?ml|json)$|postgresql\.conf$|redis\.conf$|valkey\.conf$)/i;

/**
 * @param {{ path: string; binary?: boolean }} file
 * @returns {{ role: "review"; reason?: undefined } | { role: "skip" | "low"; reason: string }}
 */
function classify({ path: p, binary }) {
  if (binary) return { role: "skip", reason: "binary" };
  for (const [reason, re] of SKIP_RULES) if (re.test(p)) return { role: "skip", reason };
  if (ALWAYS_REVIEW.test(p)) return { role: "review" };
  if (TEST_DIR.test(p) || TEST_FILE.test(p)) return { role: "low", reason: "test" };
  if (SPEC_DIR.test(p) && !SPEC_DATA.test(p)) return { role: "low", reason: "test" };
  if (DOC_DIR.test(p) || DOC_FILE.test(p)) return { role: "low", reason: "documentation" };
  return { role: "review" };
}

module.exports = {
  ALWAYS_REVIEW,
  classify,
};
