' zcode-collab gateway silent autostart
' 放在 <root>\scripts\ 下直接运行，或用 zcode-collab-root.txt 指定项目根目录
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
rootFile = fso.BuildPath(base, "zcode-collab-root.txt")
If fso.FileExists(rootFile) Then
  root = Trim(fso.OpenTextFile(rootFile, 1).ReadAll())
Else
  root = fso.GetParentFolderName(base)
End If
sh.CurrentDirectory = root
sh.Run "cmd /c """ & root & "\scripts\start-gateway.cmd""", 0, False
