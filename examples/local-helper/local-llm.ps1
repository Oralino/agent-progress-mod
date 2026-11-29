<#
Offloads bulk text work to a local model (a local OpenAI-compatible server first, Ollama as fallback), so the
caller reads a short result instead of the whole text. Not for code edits or decisions; a 7B model is a rough helper.

Usage:
  powershell -File local-llm.ps1 -Task summarize|extract|classify|ask -File <path> [-Prompt "<what to extract | labels | question>"]
                                 [-Backend auto|local-api|ollama|gateway] [-Model <name>] [-MaxWords 250] [-Log] [-ShowTable]
  -Backend local-api: a local OpenAI-compatible server on 127.0.0.1 port 1235 or 1234. ollama: Ollama on port 11434;
  without -Model it uses the first model Ollama lists. auto tries local-api, then Ollama.
  -Log: log pre-pass. Lines are normalised (timestamp, pid, numbers, hex ids -> placeholders), identical templates are
  counted exactly in code, and the model sees only the distinct templates with their true counts (no chunk merging).
  On by default for *.log files. -ShowTable also prints the template table.
  -Backend gateway: any OpenAI-compatible HTTP gateway (local or cloud). The text LEAVES this PC when the gateway
  forwards it to cloud models, so it is never picked by 'auto'. URL and key come from $env:LLM_GATEWAY_URL /
  $env:LLM_GATEWAY_KEY. One automatic retry on a 5xx or timeout.
  Text containing keys, tokens or private keys is refused (exit 4) before anything is sent.
  -Task review: -File is a diff or code, -Prompt is the focus. The code is sent with line numbers; each finding must quote
  its line, and the script checks the quote against the file in code (renumbers wrong numbers, drops invented code).
  Output: LINE n | quoted code | PROBLEM | CASE, then a "[line check ...]" footer. It cannot catch wrong reasoning.
  -Task research: no -File needed. With -Backend gateway it searches the web through the gateway (POST /v1/search) and the
  model answers from the results with source URLs; -NoSearch answers from model knowledge only (may be outdated).
  -Task generate -Prompt "<what to write>" -OutFile <new path> [-File <source for context>] [-Force] [-MaxTokens 8000]:
  writes a new file. The model returns one fenced block; the script extracts it, scans it for secrets, refuses to write
  if the answer was cut off, never overwrites an existing file without -Force, never writes to .env/credential/key
  names or into ~/.claude, checks syntax for .py and .json, and prints only a one-line result (not the code). No
  chunk-merging: the source must fit in one request. The caller must still read and run the result.
Exit codes: 0 ok, 2 no server reachable (caller should read the text itself), 3 other failure, 4 secret found in the text.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('summarize', 'extract', 'classify', 'ask', 'review', 'research', 'generate')][string]$Task,
  [string]$File = '',
  [string]$Prompt = '',
  [ValidateSet('auto', 'local-api', 'ollama', 'gateway')][string]$Backend = 'auto',
  [string]$Model = '',
  [int]$MaxWords = 250,
  # Ollama context window per request. Raise it (with -ChunkChars about 1.2 x this number) for large models.
  [int]$NumCtx = 16384,
  # Dense logs (many numbers and paths) run at about 1.5 characters per token, prose at about 4, so this is
  # sized for the dense case: ~12k tokens fits a 16k context.
  [int]$ChunkChars = 18000,
  [switch]$Log,
  [switch]$ShowTable,
  # research on the gateway searches the web by default (POST /v1/search); -NoSearch answers from model knowledge only.
  [switch]$NoSearch,
  # generate: where to write the result, replace an existing file, and the answer's token cap (default 8000).
  [string]$OutFile = '',
  [switch]$Force,
  [int]$MaxTokens = 0
)
if ($Task -eq 'generate' -and $MaxTokens -le 0) { $MaxTokens = 8000 }

$ErrorActionPreference = 'Stop'

# Pick the first reachable backend. A local OpenAI-compatible server's port is not fixed, so probe both common ports.
function Find-Backend {
  if ($Backend -eq 'gateway') {
    $url = $env:LLM_GATEWAY_URL; $key = $env:LLM_GATEWAY_KEY
    if (-not $url -or -not $key) { return $null }
    try { Invoke-RestMethod -TimeoutSec 5 -Uri "$url/v1/models" -Headers @{ Authorization = "Bearer $key" } | Out-Null } catch { return $null }
    $name = $Model; if (-not $name) { $name = 'auto' }
    return @{ Kind = 'gateway'; Base = $url.TrimEnd('/'); Model = $name; Key = $key }
  }
  if ($Backend -ne 'ollama') {
    # 127.0.0.1, not localhost: local servers often listen on IPv4 only, and localhost tries IPv6 first (~2 s lost).
    foreach ($port in 1235, 1234) {
      try {
        $list = Invoke-RestMethod -TimeoutSec 3 -Uri "http://127.0.0.1:$port/v1/models"
        $name = $Model
        if (-not $name) { $name = ($list.data | Where-Object { $_.id -notmatch 'embed' } | Select-Object -First 1).id }
        if ($name) { return @{ Kind = 'local-api'; Base = "http://127.0.0.1:$port"; Model = $name } }
      } catch { }
    }
  }
  if ($Backend -ne 'local-api') {
    try {
      # Without -Model, use the first model Ollama lists (ollama list).
      $tags = Invoke-RestMethod -TimeoutSec 3 -Uri 'http://127.0.0.1:11434/api/tags'
      $name = $Model
      if (-not $name) { $name = (@($tags.models) | Select-Object -First 1).name }
      if ($name) { return @{ Kind = 'ollama'; Base = 'http://127.0.0.1:11434'; Model = $name } }
    } catch { }
  }
  return $null
}

# One chat call. The JSON is sent as UTF-8 bytes so non-ASCII text survives Windows PowerShell 5.1.
function Invoke-Chat($be, [string]$system, [string]$user) {
  $msgs = @(@{ role = 'system'; content = $system }, @{ role = 'user'; content = $user })
  if ($be.Kind -in 'local-api', 'gateway') {
    # Cloud models are wordier and may spend tokens on hidden reasoning, so they get a larger cap.
    $cap = $MaxWords * 3; if ($be.Kind -eq 'gateway') { $cap = [Math]::Max($MaxWords * 8, 2000) }
    if ($MaxTokens -gt 0) { $cap = $MaxTokens }
    $body = @{ model = $be.Model; messages = $msgs; temperature = 0; max_tokens = $cap }
    $uri = "$($be.Base)/v1/chat/completions"
  } else {
    # think = false: reasoning models otherwise spend the whole token budget on hidden thinking and answer empty.
    $body = @{ model = $be.Model; messages = $msgs; stream = $false; think = $false; options = @{ temperature = 0; num_predict = $(if ($MaxTokens -gt 0) { $MaxTokens } else { $MaxWords * 3 }); num_ctx = $NumCtx } }
    $uri = "$($be.Base)/api/chat"
  }
  $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 6))
  $hdr = @{}; if ($be.Key) { $hdr.Authorization = "Bearer $($be.Key)" }
  $tmo = 600; if ($be.Kind -eq 'gateway') { $tmo = 180 }
  $attempt = 0
  while ($true) {
    try { $r = Invoke-RestMethod -TimeoutSec $tmo -Method Post -Uri $uri -Headers $hdr -ContentType 'application/json; charset=utf-8' -Body $bytes; break }
    catch {
      $attempt++
      # A gateway can fail transiently (a 502 or a timeout): retry once, otherwise let the caller see the error.
      if ($be.Kind -ne 'gateway' -or $attempt -ge 2 -or $_.Exception.Message -notmatch '\(5\d\d\)|timed out|timeout') { throw }
      Start-Sleep -Seconds 3
    }
  }
  # Say so when the model hit the token cap, so a cut-off answer is never mistaken for a complete one.
  if ($be.Kind -in 'local-api', 'gateway') {
    if ($r.model) { $script:usedModel = $r.model }
    $out = $r.choices[0].message.content.Trim()
    if ($r.choices[0].finish_reason -eq 'length') { $out += "`n[answer cut off at the length cap]" }
    return $out
  }
  $out = $r.message.content.Trim()
  if ($r.done_reason -eq 'length') { $out += "`n[answer cut off at the length cap]" }
  return $out
}

if ($Task -eq 'generate') {
  if (-not $Prompt -or -not $OutFile) { Write-Output 'local-llm: generate needs -Prompt and -OutFile'; exit 3 }
  if ($File -and -not (Test-Path -LiteralPath $File)) { Write-Output "local-llm: file not found: $File"; exit 3 }
  # Checked before any model call: where the result may be written.
  $outFull = [IO.Path]::GetFullPath($OutFile)
  if ($outFull -match '(^|[\\/])(\.env[^\\/]*|[^\\/]*(credential|secret)[^\\/]*|id_rsa[^\\/]*|[^\\/]*\.(pem|key|pfx|p12))$' -or $outFull -match '[\\/]\.claude[\\/]') { Write-Output "local-llm: refused: will not write to $outFull (credential-like name or the .claude config folder)"; exit 3 }
  if ((Test-Path -LiteralPath $outFull) -and -not $Force) { Write-Output "local-llm: refused: $outFull already exists (use -Force to replace it)"; exit 3 }
  if (-not (Test-Path -LiteralPath (Split-Path -Parent $outFull))) { Write-Output 'local-llm: the output folder does not exist'; exit 3 }
}
elseif ($Task -ne 'research' -and (-not $File -or -not (Test-Path -LiteralPath $File))) { Write-Output "local-llm: file not found: $File"; exit 3 }
if ($Task -eq 'research' -and -not $Prompt) { Write-Output 'local-llm: research needs -Prompt'; exit 3 }
$be = Find-Backend
if (-not $be) {
  if ($Backend -eq 'gateway') { Write-Output 'local-llm: gateway not reachable, or LLM_GATEWAY_URL / LLM_GATEWAY_KEY not set. Read the text directly.' }
  else { Write-Output 'local-llm: no local model server reachable (a local OpenAI-compatible server, or Ollama with a model pulled). Read the text directly.' }
  exit 2
}

try {
  $text = if ($Task -eq 'research' -or ($Task -eq 'generate' -and -not $File)) { '(no source file)' } else { Get-Content -LiteralPath $File -Raw -Encoding UTF8 }
  # Secret scan: anything bound for a cloud backend must not carry credentials. Refuses rather than redacts.
  $pat = '-----BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|AIza[0-9A-Za-z_-]{30,}|(?i)(api[_-]?key|secret|token|password|passwd)\s*[:=]\s*[''"]?[A-Za-z0-9_\-./+]{12,}'
  if ($be.Kind -eq 'gateway') {
    if (($text + $Prompt) -match $pat) { Write-Output 'local-llm: refused: the text looks like it contains a key, token or password. Remove it or use a local backend.'; exit 4 }
  }
  # Web research: the gateway's search endpoint returns pages; the model then answers only from those results.
  # Called by this script alone, with the user's question as the query (already secret-scanned above).
  $searched = $false
  if ($Task -eq 'research' -and $be.Kind -eq 'gateway' -and -not $NoSearch) {
    $sb2 = @{ query = $Prompt } | ConvertTo-Json
    $sr = Invoke-RestMethod -TimeoutSec 90 -Method Post -Uri "$($be.Base)/v1/search" -Headers @{ Authorization = "Bearer $($be.Key)" } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($sb2))
    $hits = @($sr.results | Select-Object -First 6)
    if ($hits.Count -gt 0) {
      $text = ($hits | ForEach-Object { $c = [string]$_.content; if ($c.Length -gt 1800) { $c = $c.Substring(0, 1800) }; "SOURCE: $($_.title)`nURL: $($_.url)`n$c" }) -join "`n`n---`n"
      $searched = $true
    }
  }
  # Review: number every line so the model cites numbers instead of counting (it counts wrongly), and keep the
  # original lines so each finding's quoted code can be checked in code afterwards.
  $srcLines = $null
  if ($Task -eq 'review') {
    $srcLines = @($text -split "`r?`n")
    $ln0 = 0
    $text = (($srcLines | ForEach-Object { $ln0++; '{0,5}| {1}' -f $ln0, $_ }) -join "`n")
  }
  $system = "You are a text-processing helper. Use only the text you are given; never invent anything. If something is not in the text, say 'not in the text'. Answer in under $MaxWords words, plain text, no preamble."
  if ($Task -eq 'research' -and $searched) { $system = "You are a research helper. Answer using only the web search results you are given; cite the URLs you used; say plainly when the results do not answer the question or disagree. Answer in under $MaxWords words, plain text, no preamble." }
  elseif ($Task -eq 'research') { $system = "You are a careful research helper with no internet access. Never invent facts, names or URLs; say when you are unsure. Answer in under $MaxWords words, plain text, no preamble." }
  if ($Task -eq 'generate') { $system = "You are a careful programmer. Write exactly the file that is asked for and nothing else. Never invent APIs or names that are not in the source you are given; if something is unclear, make the simplest reasonable choice and put a short comment in the file. Reply with ONE fenced code block containing the whole file and no text outside it." }
  $instruction = switch ($Task) {
    'summarize' { 'Summarize the key points. Keep exact names, numbers, error messages and file paths that matter.' }
    'extract'   { "Extract the following from the text and list only what actually appears in it: $Prompt" }
    'classify'  { "Classify the text (or each item in it) using only these labels: $Prompt. Give one label per item." }
    'ask'       { "Answer this question using only the text: $Prompt" }
    'review'    { "Review this code or diff for bugs, security and privacy problems, and missing edge cases. Focus: $Prompt. Every line starts with its number and a bar; those numbers are final, so cite only numbers shown and never count lines yourself. Report only problems that the shown text itself proves. Do not guess about code you cannot see (imports, other files, callers) and do not report something as missing if it could live elsewhere. Read the surrounding lines before you claim anything: an indented line may already sit inside a try or with block. Output one finding per line, most severe first, exactly in this form: LINE <number> | QUOTE <the exact code of that one line, without its number> | PROBLEM <one sentence> | CASE <a concrete failing input>. If nothing is provable, output exactly: NO FINDINGS" }
    'generate'  { "Write a new file as follows: $Prompt. The source file you may use for context follows. Reply with one fenced code block containing the complete file." }
    'research'  { if ($searched) { "Question: $Prompt. Answer from the search results in the text and name the source URLs." } else { "Answer from your own knowledge: $Prompt. Say plainly what you are unsure of or what may be outdated. You cannot browse, so give no URLs or citations you are not certain exist." } }
  }

  $isLog = $Log -or ($File -match '\.log$')
  $note = ''
  if ($isLog) {
    # Log pre-pass: exact counts come from code, never from the model. Each template keeps its first line number
    # and one raw example (so ids like a traceback's line number survive normalisation).
    $groups = [ordered]@{}
    $n = 0
    foreach ($line in ($text -split "`r?`n")) {
      $n++
      if ($line.Trim() -eq '') { continue }
      $t = $line -replace '^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}([,.]\d+)?(Z|[+-]\d{2}:?\d{2})?\s*', '' -replace '^\[\d+\]\s*', ''
      $t = $t -replace '\b0x[0-9a-fA-F]+', '<HEX>' -replace '-?\d+(\.\d+)?', '<N>'
      if ($groups.Contains($t)) { $groups[$t].Count++; $groups[$t].Last = $n }
      else { $groups[$t] = [pscustomobject]@{ Count = 1; First = $n; Last = $n; Example = $line.Trim() } }
    }
    $rows = $groups.Values | ForEach-Object {
      $ex = $_.Example; if ($ex.Length -gt 220) { $ex = $ex.Substring(0, 220) + '...' }
      "count=$($_.Count) lines=$($_.First)-$($_.Last) | $ex"
    }
    $header = "This is a log reduced to distinct line templates. Each row: exact count (computed by code, quote it as is, never recount or add up), first-last line number, then one example line (numbers and ids in other lines of the same template may differ). Total lines: $n, distinct templates: $($groups.Count)."
    if ($ShowTable) { Write-Output ($rows -join "`n") }
    $text = $rows -join "`n"
    $instruction = "$header`n$instruction"
    $note = ", log pre-pass: $n lines -> $($groups.Count) templates"
  }
  if ($searched) { $note += ', web search results' }

  # generate never chunks (chunk answers cannot be merged into one file): the source must fit in one request.
  if ($Task -eq 'generate') {
    if ($text.Length -gt ($ChunkChars * 2)) { Write-Output "local-llm: the source is $($text.Length) characters, too large for generate in one request; name a smaller file or raise -ChunkChars"; exit 3 }
    $ChunkChars = $text.Length + 1000
  }
  # Split long input at line boundaries; each chunk is answered separately, then the answers are merged.
  $chunks = New-Object System.Collections.Generic.List[string]
  $sb = New-Object System.Text.StringBuilder
  foreach ($line in ($text -split "`r?`n")) {
    if (($sb.Length + $line.Length) -gt $ChunkChars -and $sb.Length -gt 0) { $chunks.Add($sb.ToString()); [void]$sb.Clear() }
    [void]$sb.AppendLine($line)
  }
  if ($sb.Length -gt 0) { $chunks.Add($sb.ToString()) }

  $parts = @()
  foreach ($c in $chunks) { $parts += Invoke-Chat $be $system "$instruction`n`n--- TEXT ---`n$c" }
  if ($parts.Count -eq 1) { $answer = $parts[0] }
  elseif ($Task -eq 'review') { $answer = ($parts -join "`n") }   # findings are line-based: concatenate, never re-merge
  else {
    $merged = ($parts | ForEach-Object -Begin { $i = 0 } -Process { $i++; "[part $i]`n$_" }) -join "`n`n"
    $answer = Invoke-Chat $be $system "Merge these partial answers into one answer to the same task ($instruction). Drop duplicates.`n`n$merged"
  }
  if ($be.Kind -eq 'gateway') { Write-Output "[local-llm: gateway (cloud), model $($script:usedModel) chosen by the gateway, $($chunks.Count) chunk(s)$note; unverified; text left this PC]" }
  else { Write-Output "[local-llm: $($be.Model) via $($be.Kind), $($chunks.Count) chunk(s)$note; unverified, a small local model]" }
  # Review check, done in code: each finding's quoted line must exist in the file. A finding whose quote is on a
  # different line gets its number corrected; one whose quote exists nowhere is dropped as unsupported.
  # (This catches wrong numbers and invented code, not wrong reasoning: the lead still reads every finding.)
  if ($Task -eq 'review' -and $srcLines) {
    $normLines = @($srcLines | ForEach-Object { ($_ -replace '\s+', ' ').Trim() })
    $kept = New-Object System.Collections.Generic.List[string]
    $nOk = 0; $nFixed = 0; $nDropped = 0; $nUnchecked = 0
    foreach ($raw in ($answer -split "`r?`n")) {
      $l2 = ($raw -replace '^[\s*\->`]+', '').Trim()
      if (-not $l2 -or $l2 -match '^NO FINDINGS') { continue }
      if ($l2 -notmatch '^LINE\s+(\d+)\s*\|\s*QUOTE\s+(.*?)\s*\|\s*PROBLEM(.*)$') { $kept.Add("[unchecked] $l2"); $nUnchecked++; continue }
      $claimed = [int]$Matches[1]
      $q = (($Matches[2] -replace '\s+', ' ').Trim()).Trim([char[]]@('"', "'", '`'))
      $rest = $Matches[3]
      if ($q.Length -lt 4) { $kept.Add("[unchecked] $l2"); $nUnchecked++; continue }
      if ($claimed -ge 1 -and $claimed -le $normLines.Count -and $normLines[$claimed - 1].Contains($q)) {
        $kept.Add("LINE $claimed | $q | PROBLEM$rest"); $nOk++; continue
      }
      $cands = @(1..$normLines.Count | Where-Object { $normLines[$_ - 1].Contains($q) })
      if ($cands.Count -eq 0) { $nDropped++; continue }
      $best = $cands | Sort-Object { [Math]::Abs($_ - $claimed) } | Select-Object -First 1
      $kept.Add("LINE $best (model said $claimed) | $q | PROBLEM$rest"); $nFixed++
    }
    if ($kept.Count -eq 0) { $kept.Add('NO VERIFIED FINDINGS') }
    $answer = ($kept -join "`n") + "`n[line check: $nOk verified, $nFixed renumbered, $nDropped dropped (quoted code not in the file), $nUnchecked unparsed; findings are still unverified reasoning]"
  }
  # Generate: extract the fenced block, refuse unsafe results, write the file, check syntax, print one line.
  if ($Task -eq 'generate') {
    if ($answer -match '\[answer cut off at the length cap\]') { Write-Output 'local-llm: generate failed: the answer was cut off, so nothing was written. Raise -MaxTokens or ask for a smaller file.'; exit 3 }
    $code = $answer
    if ($answer -match '(?s)```[A-Za-z0-9_+.-]*[ \t]*\r?\n(.*?)\r?\n[ \t]*```') { $code = $Matches[1] }
    if (-not $code.Trim()) { Write-Output 'local-llm: generate failed: the model returned no code, nothing written.'; exit 3 }
    if ($code -match $pat) { Write-Output 'local-llm: refused: the generated code contains something that looks like a key or password; nothing written.'; exit 4 }
    [IO.File]::WriteAllText($outFull, ($code.TrimEnd() + "`n"), (New-Object Text.UTF8Encoding($false)))
    $lines = @($code -split "`r?`n").Count
    $syntax = 'not checked'
    if ($outFull -match '\.py$') {
      $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
      $pyOut = & python -I -c "import ast,sys; ast.parse(open(sys.argv[1], encoding='utf-8').read())" $outFull 2>&1
      $rc = $LASTEXITCODE; $ErrorActionPreference = $old
      if ($rc -eq 0) { $syntax = 'python syntax ok' } else { $syntax = 'PYTHON SYNTAX ERROR: ' + (($pyOut | Select-Object -Last 1) -as [string]) }
    } elseif ($outFull -match '\.json$') {
      try { $null = Get-Content -Raw -LiteralPath $outFull | ConvertFrom-Json; $syntax = 'json ok' } catch { $syntax = 'JSON ERROR: ' + $_.Exception.Message }
    }
    Write-Output "wrote $lines lines to $outFull; $syntax. Unverified: read it and run it before trusting it."
    exit 0
  }
  Write-Output $answer
} catch {
  $hint = ''
  if ($_.Exception.Message -match '\(400\)') { $hint = ' (400 usually means a chunk overflowed the model context; retry with a smaller -ChunkChars)' }
  Write-Output "local-llm: failed: $($_.Exception.Message)$hint"
  exit 3
}
