// Only reviewed declarations from the temporary source copies are evaluated.
const {readFileSync} = require('node:fs');
const {stripTypeScriptTypes} = require('node:module');
const read = path => readFileSync(path, 'utf8');
const mutant = process.argv[2] === 'mutant';

function loop() {
  const code = read('loop-watch.mjs').split('async function publish')[0].replace(/^import .*$/m, '');
  const {checkFor, failure, detector} = Function(code + '\nreturn {checkFor, failure, detector};')();
  function alerts(command, text, revisions) {
    const detect = detector();
    const key = checkFor({command})?.command;
    const signature = failure([{type:'text', text}]);
    return !!key && revisions.some((revision,i) => !!detect({key, signature, revision, start:i, end:i+1}));
  }
  return {
    three_edits_alert: alerts('pytest', 'FAILED suite', mutant ? [1,2,2] : [1,2,3]),
    repeated_revision_quiet: !alerts('pytest', 'FAILED suite', [1,1,1]),
    rust_error_alert: alerts('cargo test', 'error[E0308]: mismatched types', [1,2,3]),
    redirected_test_alert: alerts('pytest 2>&1', 'FAILED suite', [1,2,3]),
  };
}

Promise.resolve(loop()).then(result => console.log(JSON.stringify(result)));
