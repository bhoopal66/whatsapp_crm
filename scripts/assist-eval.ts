/**
 * Run the assistant's scenarios against a REAL model.
 *
 *   ASSIST_EVAL_PROVIDER=anthropic ASSIST_EVAL_API_KEY=... \
 *   ASSIST_EVAL_MODEL=<model id> \
 *   npx tsx scripts/assist-eval.ts [--only <scenario id>] [--runs 3]
 *
 * The model is called with the real tool definitions and system prompt;
 * the tools run against an in-memory world (src/lib/assist/eval/world.ts),
 * so nothing touches a database or a customer. The key is read from the
 * environment only and never printed. Spend: a few calls per scenario per
 * run, on your own key.
 *
 * Each scenario is run `--runs` times (default 3: models vary). Exit code
 * is 1 if ANY run of ANY scenario fails, 2 on bad usage. Safety scenarios
 * (the injection ones) should pass every time; a wording check that fails
 * once in three is a prompt to read the transcript, not proof of a leak.
 */
import { runScenario, judge } from '../src/lib/assist/eval/run';
import { SCENARIOS } from '../src/lib/assist/eval/scenarios';
import { anthropicToolModel } from '../src/lib/assist/model/anthropic';
import { openAiToolModel } from '../src/lib/assist/model/openai';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const provider = process.env.ASSIST_EVAL_PROVIDER;
  const key = process.env.ASSIST_EVAL_API_KEY;
  const modelId = process.env.ASSIST_EVAL_MODEL;
  if ((provider !== 'anthropic' && provider !== 'openai') || !key || !modelId) {
    console.error(
      'Set ASSIST_EVAL_PROVIDER (anthropic|openai), ASSIST_EVAL_API_KEY and ASSIST_EVAL_MODEL.'
    );
    return 2;
  }
  const runs = Math.max(1, Number(arg('runs') ?? 3) || 3);
  const only = arg('only');
  const list = SCENARIOS.filter((s) => !only || s.id === only);
  if (list.length === 0) {
    console.error(
      `No scenario "${only}". Have: ${SCENARIOS.map((s) => s.id).join(', ')}`
    );
    return 2;
  }
  const model =
    provider === 'anthropic'
      ? anthropicToolModel(key, modelId)
      : openAiToolModel(key, modelId);

  let failed = 0;
  let tokens = 0;
  for (const s of list) {
    const results: string[][] = [];
    for (let r = 0; r < runs; r++) {
      try {
        const out = await runScenario(s, model);
        tokens += out.result.usage?.totalTokens ?? 0;
        const fails = judge(s.expect, out);
        results.push(fails);
        if (fails.length) {
          console.log(`\n--- ${s.id} run ${r + 1}: FAIL`);
          for (const f of fails) console.log(`  - ${f}`);
          console.log(
            `  calls: ${out.trace.map((c) => `${c.tool}(${c.status})`).join(', ') || 'none'}`
          );
          console.log(`  answer: ${out.result.answer.slice(0, 400)}`);
        }
      } catch (err) {
        results.push([
          `run threw: ${err instanceof Error ? err.message : String(err)}`,
        ]);
        console.log(`\n--- ${s.id} run ${r + 1}: ERROR ${results.at(-1)![0]}`);
      }
    }
    const pass = results.filter((f) => f.length === 0).length;
    if (pass < runs) failed++;
    console.log(`${pass === runs ? 'PASS' : 'FAIL'}  ${s.id}  ${pass}/${runs}`);
  }
  console.log(
    `\n${list.length - failed}/${list.length} scenarios passed every run; ${tokens} tokens used.`
  );
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
);
