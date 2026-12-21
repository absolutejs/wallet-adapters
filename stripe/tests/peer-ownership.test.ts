import { describe, expect, test } from "bun:test";

type PackageContract = {
  absolutejs?: {
    runtimePeers?: Record<
      string,
      { artifactImports?: string[]; tested?: string }
    >;
  };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};

const packageContract = (await Bun.file(
  new URL("../package.json", import.meta.url),
).json()) as PackageContract;

describe("Wallet dependency ownership", () => {
  test("uses one host-owned Wallet and transitive Agency runtime", () => {
    expect(
      packageContract.dependencies?.["@absolutejs/wallet"],
    ).toBeUndefined();
    expect(packageContract.peerDependencies?.["@absolutejs/wallet"]).toBe(
      ">=0.12.0 <0.14.0",
    );
    expect(packageContract.devDependencies?.["@absolutejs/wallet"]).toBe(
      "0.13.0",
    );
    expect(packageContract.devDependencies?.["@absolutejs/agency"]).toBe(
      "0.8.0",
    );
    expect(packageContract.scripts?.build).toContain(
      "--external @absolutejs/wallet",
    );
    expect(
      packageContract.absolutejs?.runtimePeers?.["@absolutejs/wallet"]
        ?.artifactImports,
    ).toEqual(["@absolutejs/wallet"]);
    expect(
      packageContract.absolutejs?.runtimePeers?.stripe?.artifactImports,
    ).toEqual([]);
  });
});
