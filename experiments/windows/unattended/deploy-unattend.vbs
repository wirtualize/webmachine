' Deploy C:\unattend.xml inside WinPE from a typed base64 file.
'
' tiny10's WinPE has no certutil, findstr, where or PowerShell, and the
' official 22H2 WinPE has no findstr either. cscript + MSXML are present.
' MSXML can decode bin.base64, but VBScript cannot index the Byte() SAFEARRAY
' it returns, and ADODB.Stream is absent, so this decodes base64 itself and
' writes the ASCII answer file with Scripting.FileSystemObject, then parses it
' with MSXML to prove it is well formed.
'
' Usage in WinPE:
'   copy con X:\u.b64        (type the base64, Ctrl+Z, Enter)
'   cscript //nologo X:\d.vbs
'   X:\sources\setup.exe /unattend:C:\unattend.xml
Set fso = CreateObject("Scripting.FileSystemObject")
Set ts = fso.OpenTextFile("X:\u.b64", 1)
b64 = ts.ReadAll
ts.Close
b64 = Replace(b64, Chr(13), "")
b64 = Replace(b64, Chr(10), "")
b64 = Replace(b64, " ", "")
a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
s = ""
For i = 1 To Len(b64) Step 4
c1 = InStr(a, Mid(b64, i, 1)) - 1
c2 = InStr(a, Mid(b64, i + 1, 1)) - 1
c3 = InStr(a, Mid(b64, i + 2, 1)) - 1
c4 = InStr(a, Mid(b64, i + 3, 1)) - 1
s = s & Chr((c1 * 4 + Int(c2 / 16)) And 255)
If Mid(b64, i + 2, 1) <> "=" Then s = s & Chr(((c2 And 15) * 16 + Int(c3 / 4)) And 255)
If Mid(b64, i + 3, 1) <> "=" Then s = s & Chr(((c3 And 3) * 64 + c4) And 255)
Next
Set out = fso.CreateTextFile(WScript.Arguments(0), True)
out.Write s
out.Close
Set chk = CreateObject("MSXML2.DOMDocument.6.0")
chk.async = False
ok = chk.load(WScript.Arguments(0))
WScript.Echo "size=" & fso.GetFile(WScript.Arguments(0)).Size & " parse=" & ok
If Not ok Then WScript.Echo "line=" & chk.parseError.line & " col=" & chk.parseError.linepos & " reason=" & chk.parseError.reason
