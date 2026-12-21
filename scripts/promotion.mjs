import assert from 'node:assert/strict';

// Worker 和 GitHub 无法原子提交。先记录目标版本，恢复时只核对和同步 Git。
export async function promote({ sha, resume, pending, record, main, deploy, verify, push }) {
  if (resume) {
    assert.equal(pending?.sha, sha, '恢复版本必须与未完成的发布一致');
  } else {
    assert(!pending, '上次发布未完成，请先核对线上版本和发布记录');
    record({ sha, previous: main() });
    deploy();
  }
  await verify();
  if (main() !== sha) {
    try {
      push();
    } catch (error) {
      // 推送后连接中断时，远端可能已经接收了提交。
      if (main() !== sha) throw error;
    }
  }
  assert.equal(main(), sha, '远端 main 尚未同步');
  record(null);
}
