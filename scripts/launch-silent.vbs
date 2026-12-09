Option Explicit

Dim fso, shell, scriptDir, projectDir, entryScript, nodeExe, command

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectDir = fso.GetParentFolderName(scriptDir)
entryScript = fso.BuildPath(projectDir, "src\index.js")

If WScript.Arguments.Count > 0 And Len(Trim(WScript.Arguments(0))) > 0 Then
    nodeExe = WScript.Arguments(0)
Else
    nodeExe = "node"
End If

If Not fso.FileExists(entryScript) Then
    WScript.Quit 1
End If

shell.CurrentDirectory = projectDir
command = """" & nodeExe & """ """ & entryScript & """"

' 0 = Hidden window, True = Wait so Task Scheduler tracks status and auto-restarts on failure
shell.Run command, 0, True
