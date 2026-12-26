' EUREX - lancement cache de l'agent CONTROLE FISCAL.
' Utilise par la cle Run HKCU : une fenetre console ouverte en continu serait
' genante, donc on passe par wscript (fenetre invisible, processus en tache).
Option Explicit

Dim sh, fso, here, nodeExe, cfgPath, cmd, candidates, c
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

here = fso.GetParentFolderName(WScript.ScriptFullName)

' node.exe : emplacements usuels, sinon on se fie au PATH de la session.
nodeExe = ""
candidates = Array( _
  sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
  sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%\nodejs\node.exe"), _
  sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe"))
For Each c In candidates
  If Len(c) > 0 And fso.FileExists(c) Then
    nodeExe = c
    Exit For
  End If
Next
If nodeExe = "" Then nodeExe = "node"

cfgPath = fso.BuildPath(here, "config.json")

' Chemins entre guillemets : le dossier du projet contient des espaces.
cmd = """" & nodeExe & """ """ & fso.BuildPath(here, "agent.mjs") & _
      """ --config """ & cfgPath & """"

sh.CurrentDirectory = here
' 0 = fenetre cachee, False = ne pas attendre la fin du processus.
sh.Run cmd, 0, False
