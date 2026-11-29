import { beforeEach, describe, expect, test, vi } from "vite-plus/test";

import { promptAddArgs } from "./add.js";

interface SelectCall {
  initialValue?: string;
  options: { label: string; value: string }[];
}

interface PromptState {
  selectAnswer: string;
  selectCalls: SelectCall[];
}

const prompts = vi.hoisted((): PromptState => ({
  selectAnswer: "none",
  selectCalls: [],
}));

vi.mock("../ui.js", () => ({
  cancel: () => {},
  confirm: () => false,
  intro: () => {},
  isCancel: () => false,
  outro: () => {},
  select: (options: SelectCall) => {
    prompts.selectCalls.push(options);
    return prompts.selectAnswer;
  },
  text: ({ message }: { message: string }) =>
    message === "Package name" ? " lodash " : "",
  ui: {},
}));

describe("promptAddArgs package.json choice", () => {
  beforeEach(() => {
    prompts.selectCalls.length = 0;
  });

  test("offers three link choices and defaults to Do not link", async () => {
    prompts.selectAnswer = "none";
    const args = await promptAddArgs({ suppressBanners: true });
    expect(prompts.selectCalls).toHaveLength(1);
    const [call] = prompts.selectCalls;
    expect(call?.initialValue).toBe("none");
    expect(call?.options.map((option) => option.value)).toEqual([
      "none",
      "dependencies",
      "devDependencies",
    ]);
    expect(call?.options[0]?.label).toBe("Do not link");
    expect(args).toEqual({
      git: undefined,
      name: "lodash",
      ref: undefined,
      save: true,
      withDeps: false,
    });
  });

  test.each(["dependencies", "devDependencies"])(
    "choosing %s requests that bucket",
    async (bucket) => {
      prompts.selectAnswer = bucket;
      const args = await promptAddArgs({ suppressBanners: true });
      expect(args?.packageJson).toBe(bucket);
    }
  );
});
