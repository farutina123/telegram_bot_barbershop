# Останавливает процессы node этого бота (иначе Telegram 409 при втором экземпляре).
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
  $c = $_.CommandLine
  if (-not $c) { return $false }
  ($c -match 'telegram_bot_barbershop' -and $c -match 'bot') -or ($c -match 'src[/\\]bot\.js')
} | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
