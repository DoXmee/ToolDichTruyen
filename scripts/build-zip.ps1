$items = (Get-ChildItem -LiteralPath 'E:\Tool dịch truyện\release\ToolDichTruyen-v1.3.0').FullName
Write-Host 'Compressing to Downloads...'
Compress-Archive -LiteralPath $items -DestinationPath 'C:\Users\dthuo\Downloads\ToolDichTruyen-v1.3.0-MoiNhat.zip' -CompressionLevel Optimal -Force
Write-Host 'Copying to E: release...'
Copy-Item -LiteralPath 'C:\Users\dthuo\Downloads\ToolDichTruyen-v1.3.0-MoiNhat.zip' -Destination 'E:\Tool dịch truyện\release\ToolDichTruyen-v1.3.0-MoiNhat.zip' -Force
if (Test-Path 'D:\Tool dịch truyện\release') {
    Write-Host 'Copying to D: release...'
    Copy-Item -LiteralPath 'C:\Users\dthuo\Downloads\ToolDichTruyen-v1.3.0-MoiNhat.zip' -Destination 'D:\Tool dịch truyện\release\ToolDichTruyen-v1.3.0-MoiNhat.zip' -Force
}
Write-Host 'Done!'
