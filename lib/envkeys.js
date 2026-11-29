// 不能作为凭证键名的系统变量名单。
//
// 键名规则只校验 ^[A-Z][A-Z0-9_]*$，所以 PATH / LD_PRELOAD 都是「合法键名」。
// 但它们一旦入库并被默认全量注入，就会覆盖子进程的查找/加载行为，把命令环境整个
// 毁掉（且失败方式不可读：execFile 会以 exitCode 1 + 空输出结束）。
//
// 这里独立成模块，让 store（写入校验）与 exec（注入过滤）共用同一份定义，
// 同时避免 store 依赖 child_process。

export const RESERVED_ENV_KEYS = new Set([
  // 进程自省与查找路径
  'PATH', 'HOME', 'SHELL', 'USER', 'LOGNAME', 'PWD', 'OLDPWD', 'TMPDIR', 'TEMPDIR',
  // 动态链接器：能改变任意进程加载什么代码
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'LD_DEBUG', 'LD_PROFILE',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH',
  // 各运行时的启动钩子
  'NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'IFS',
  'PS4', 'PROMPT_COMMAND', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME',
  'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS',
  // 凭据/口令的旁路入口：不该用「凭证」自己去指向另一个凭证
  'GIT_ASKPASS', 'SSH_ASKPASS', 'DSH_BWS_PASSPHRASE', 'DSH_BWS_PASSPHRASE_FILE',
  'DSH_BWS_KEY_FILE', 'DSH_BWS_DATA_DIR'
])

/** 键名是否属于「不得作为凭证」的系统变量（大小写不敏感）。 */
export function isReservedEnvKey (key) {
  return RESERVED_ENV_KEYS.has(String(key ?? '').toUpperCase())
}

/** 给用户看的拒绝理由。 */
export function reservedKeyMessage (key) {
  return `「${key}」是系统环境变量，不能作为凭证键名：它会被注入子进程并覆盖 ` +
    'PATH / 动态链接器 / 运行时启动钩子一类的加载行为。请换一个业务化的名字（如 APP_PATH、DEPLOY_HOME）。'
}
