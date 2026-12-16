#requires -Version 7.2
# 从同目录 README 的章节、知识点和三条说明生成 XMind。无需额外模块。
using namespace System.IO.Compression

$ErrorActionPreference = 'Stop'
$markdown = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'README.md') -Encoding utf8
$output = Join-Path $PSScriptRoot 'shopcare-agent.xmind'
$colors = @('#12645B','#2D5886','#674498','#995119','#A43D55','#176480','#584C95','#246B45','#964532','#245891')
$labels = @('已做','待做','注意点')
$chapters = @()
$chapter = $null
$item = $null
foreach ($line in $markdown) {
    if ($line -match '^## (\d\d) (.+)$') {
        $chapter = @{ number=$Matches[1]; name=$Matches[2]; topics=@() }
        if ([int]$chapter.number -ne ($chapters.Count + 1)) { throw "章节编号错误 $line" }
        $chapters += $chapter
        $item = $null
    } elseif ($line -match '^## ') {
        $chapter = $null
        $item = $null
    } elseif ($chapter -and $line -match '^\*(.+?)\* · (.+)$') {
        $chapter.description = $Matches[2]
    } elseif ($chapter -and $line -match '^### ((\d\d)\.(\d+)) (.+)$') {
        $item = @{ number=$Matches[1]; title=$Matches[4]; fields=[ordered]@{}; paths=@() }
        if ($Matches[2] -ne $chapter.number -or [int]$Matches[3] -ne ($chapter.topics.Count + 1)) {
            throw "知识点编号错误 $line"
        }
        $chapter.topics += $item
    } elseif ($item -and $line -match '^- \*\*(.+?)\*\*\s+(.+)$') {
        $label = $Matches[1]
        $body = $Matches[2]
        if ($label -ne $labels[$item.fields.Count]) { throw "字段缺失、重复或顺序错误 $line" }
        foreach ($link in [regex]::Matches($body, '\[.+?\]\((.+?)\)')) {
            $target = $link.Groups[1].Value.Split('#')[0]
            if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot $target))) { throw "缺少引用 $target" }
            $item.paths += $target -replace '^\.\./\.\./','' -replace '^\.\./','docs/'
        }
        $item.fields[$label] = $body -replace '\[(.+?)\]\(.+?\)','$1'
    }
}
$count = ($chapters | ForEach-Object { $_.topics.Count } | Measure-Object -Sum).Sum
if (!$count -or !($markdown -match "$($chapters.Count) 个领域，$count 个知识点")) {
    throw '请核对目录、章节格式及开篇计数。'
}

# 稳定 ID 让跨画布跳转可复现。分章只展开第一项，余项保留完整子节点和笔记。
function New-MapTopic($id, $title, $fill, $ink, $size) {
    $style = [ordered]@{
        'fo:font-size' = "$($size)pt"
        'fo:color' = $ink
        'fo:font-weight' = $(if ($size -ge 13) {'bold'} else {'normal'})
        'svg:fill' = $fill
        'shape-class' = 'org.xmind.topicShape.roundedRect'
    }
    return [ordered]@{
        id=$id; class='topic'; title=$title
        style=[ordered]@{ id="style-$id"; type='topic'; properties=$style }
    }
}

function New-MapSheet($id, $name, $topic, $layout) {
    $topic.structureClass = "org.xmind.ui.$layout"
    return [ordered]@{ id=$id; class='sheet'; title=$name; rootTopic=$topic; theme=@{} }
}

$overview = New-MapTopic 'home' "ShopCare`nAI Agent 工程" '#142B46' '#FFFFFF' 21
$overview.notes = @{ plain=@{ content="共 $count 个知识点。选择章节跳转到对应画布，展开知识点即可查看已做、待做、注意点。源码路径见节点笔记和配套文档。" } }
$overview.children = @{ attached=@() }
$sheets = @(New-MapSheet 'overview' '00 总览' $overview 'map.clockwise')
foreach ($group in $chapters) {
    if (!$group.description -or !$group.topics.Count) { throw "空章节 $($group.name)" }
    $num = $group.number
    $heading = "$num $($group.name)"
    $color = $colors[([int]$num - 1) % $colors.Count]
    $shortcut = New-MapTopic "index-$num" $heading $color '#FFFFFF' 14
    $shortcut.href = "xmind:#chapter-$num"
    $shortcut.notes = @{ plain=@{ content=$group.description } }
    $shortQuestion = $group.description.Split('？')[0] + '？'
    $leaf = New-MapTopic "question-$num" $shortQuestion '#F1F5F9' '#223449' 11
    $leaf.customWidth = 238
    $shortcut.children = @{ attached=@($leaf) }
    $overview.children.attached += $shortcut

    $root = New-MapTopic "chapter-$num" $heading $color '#FFFFFF' 18
    $root.notes = @{ plain=@{ content=$group.description } }
    $root.children = @{ attached=@() }
    $sheets += New-MapSheet "sheet-$num" $heading $root 'logic.right'
    foreach ($point in $group.topics) {
        if ($point.fields.Count -ne 3) { throw "知识点缺少说明 $($point.title)" }
        $key = 'point-' + $point.number.Replace('.','-')
        $topic = New-MapTopic $key "$($point.number) $($point.title)" '#EEF3F8' $color 13
        $topic.customWidth = 268
        if ($root.children.attached.Count -gt 0) { $topic.branch = 'folded' }
        $topic.children = @{ attached=@() }
        $notes = @()
        foreach ($index in 0..2) {
            $label = $labels[$index]
            $text = "$($label)　$($point.fields[$label])"
            $notes += $text
            $fill = @('#DCF5EC','#E5EDFF','#FFF0D5')[$index]
            $ink = @('#145348','#1E407E','#763C12')[$index]
            $field = New-MapTopic "$key-$index" $text $fill $ink 11
            $field.customWidth = 410
            $topic.children.attached += $field
        }
        if ($point.paths.Count) { $notes += $point.paths }
        $topic.notes = @{ plain=@{ content=($notes -join "`n`n") } }
        $root.children.attached += $topic
    }
}

# 使用现代 XMind 的 JSON 包。先在内存生成完整文件，再替换同名导图。
$entries = [ordered]@{
    'content.json' = $sheets
    'metadata.json' = @{ creator=[ordered]@{ name='ShopCare'; version='1.0' } }
    'manifest.json' = @{ 'file-entries'=[ordered]@{ 'content.json'=@{}; 'metadata.json'=@{} } }
}
$buffer = [IO.MemoryStream]::new()
$zip = [ZipArchive]::new($buffer, [ZipArchiveMode]::Create, $true)
try {
    foreach ($entry in $entries.GetEnumerator()) {
        $file = $zip.CreateEntry($entry.Key)
        $file.LastWriteTime = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
        $writer = [IO.StreamWriter]::new($file.Open(), [Text.UTF8Encoding]::new($false))
        try { $writer.Write((ConvertTo-Json -InputObject $entry.Value -Depth 32 -Compress)) }
        finally { $writer.Dispose() }
    }
} finally { $zip.Dispose() }
[IO.File]::WriteAllBytes($output, $buffer.ToArray())
$buffer.Dispose()
Write-Output "已生成 $($sheets.Count) 张画布，$count 个知识点。"
