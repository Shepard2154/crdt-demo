// Startup diagnostics are useful locally and in SigNoz, but must not expose credentials.
export function startupError(error, stage, env = process.env) {
  function redact(value) {
    let text = String(value ?? '');
    const secrets = Object.entries(env).filter(([key, value]) => value && /PASSWORD|SECRET|TOKEN|DATABASE_URL|HEADERS/.test(key));
    for (const [, secret] of secrets.sort((a, b) => b[1].length - a[1].length)) text = text.split(secret).join('[REDACTED]');
    return text.replace(/(\w+:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[REDACTED]@');
  }
  const hints = {
    EACCES: 'Нет прав доступа. Проверьте владельца и права указанного пути для пользователя контейнера (uid 1000), либо право привязки указанного порта.',
    EPERM: 'Операция запрещена ОС. Проверьте права пользователя контейнера и ограничения файловой системы.',
    EADDRINUSE: 'Порт уже занят. Остановите другой процесс или исправьте PORT/ports в compose.yaml.',
    ENOTFOUND: 'Имя хоста не найдено. Проверьте адрес DATABASE_URL и сеть контейнеров.',
    ECONNREFUSED: 'Соединение отклонено. Проверьте доступность PostgreSQL, хост и порт DATABASE_URL.',
    '28P01': 'PostgreSQL отклонил пароль. Согласуйте DATABASE_URL и пароль роли в PostgreSQL.',
    '28000': 'PostgreSQL отклонил роль или способ авторизации. Проверьте роль и pg_hba.conf.',
    '3D000': 'База данных не существует. Проверьте имя базы в DATABASE_URL.',
  };
  return {
    error_type: error?.name ?? 'Error', error_code: error?.code,
    startup_stage: stage, error_message: redact(error?.message ?? error),
    ...(error?.path !== undefined ? { error_path: redact(error.path) } : {}),
    ...(error?.syscall ? { error_operation: error.syscall } : {}),
    ...(error?.address ? { error_address: error.address, error_port: error.port } : {}),
    error_hint: hints[error?.code] ?? 'Исправьте указанную настройку. Параметры контейнера находятся в compose.yaml.',
    logs: 'docker compose logs --tail=100 server',
  };
}
