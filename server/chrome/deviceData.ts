import { copyImages, imageScope } from './imageCache';
import { isRegistered } from './session';
import { replicaTargets, withReplica } from './sync';

type Target = Awaited<ReturnType<typeof replicaTargets>>[number];

async function inspect(target: Target, expected?: string) {
  const scope = await imageScope(target.endpoint, target);
  return withReplica(target, (snapshot, erase) => navigator.locks.request('server-images-' + scope, () =>
    navigator.locks.request('device', async () => {
      const registered = await isRegistered(target);
      const usage = await copyImages(scope);
      const proof = JSON.stringify([scope, snapshot, usage]);
      if (expected !== undefined) {
        if (registered || proof !== expected) throw new Error('409');
        await copyImages(scope, true);
        await erase();
      }
      return { target, registered, usage, proof, ...snapshot };
    })));
}

/** 全世代の端末データを、解除した登録も含めて調べる。 */
export async function deviceData(onUnavailable?: (target: Target) => void) {
  const rows = [];
  for (const target of await replicaTargets()) {
    try {
      rows.push(await inspect(target));
    } catch (error) {
      if (!onUnavailable) throw error;
      onUnavailable(target);
    }
  }
  return rows;
}

/** 確認時に登録がなく、現在も同じ内容の複製だけを消去する。 */
export async function eraseCopy(row: Awaited<ReturnType<typeof inspect>>) {
  if (row.registered) throw new Error('409');
  await inspect(row.target, row.proof);
}
