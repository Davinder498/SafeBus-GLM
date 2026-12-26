import { readFileSync } from 'node:fs';
import { assessFleetStage, fleetTarget } from './lib/fleet-qualification.mjs';

try {
  const workload = JSON.parse(
    readFileSync(new URL('../docs/governance/capacity-workload.json', import.meta.url), 'utf8'),
  );
  const [fleet, mode, ...rest] = process.argv.slice(2);
  if (
    !/^(100|500|1000|5000|10000)$/.test(fleet) ||
    !['--target', '--stdin'].includes(mode) ||
    rest.length
  )
    throw Error();
  const buses = Number(fleet);
  if (mode === '--target') {
    console.log(
      JSON.stringify({ planningOnly: true, target: fleetTarget(workload, buses) }, null, 2),
    );
  } else {
    let input = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) {
      input += chunk;
      if (input.length > 16384) throw Error();
    }
    const assessment = assessFleetStage(workload, buses, JSON.parse(input));
    console.log(JSON.stringify({ independentReviewRequired: true, ...assessment }, null, 2));
    if (!assessment.thresholdsMet) process.exitCode = 1;
  }
} catch {
  console.error('Use a supported fleet and --target or --stdin with bounded aggregate JSON.');
  process.exitCode = 2;
}
