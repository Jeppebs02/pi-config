# Proxmark client version (PM5, Windows)

Recorded with `pm3run.py "hw version"` on 2026-11-28, client `E:\proxmark5\ProxSpace\pm3\proxmark3\client\proxmark3.exe`, port COM4.
Build the Linux client from the commit below (`56c0eb505`) so client and firmware match.

```
 [ Proxmark5 ]

 [ Client ]
  Iceman/master/v4.23346-1143-g77378648f-suspect 2026-11-27 17:15:50 56c0eb505
  Compiler.................. MinGW-w64 13.2.0
  Platform.................. Windows (64b) / x86_64
  Readline support.......... present
  QT GUI support............ present
  Native BT support......... absent
  Python script support..... present ( 3.11.5 )
  Python SWIG support....... present
  Lua script support........ present ( 5.4.6 )
  Lua SWIG support.......... present

 [ Model ]
  Firmware.................. PM5
  External flash............ present

 [ ARM ]
  Bootrom.... Iceman/master/v4.23346-1143-g77378648f-suspect 2026-11-27 17:14:48 56c0eb505
  OS......... Iceman/master/v4.23346-1143-g77378648f-suspect 2026-11-27 17:14:56 56c0eb505
  Compiler... GCC 12.2.0

 [ FPGA ]
  Usercode... 0x000006CB ( ok )

 [ Hardware ]
  --= uC: AT32F437
  --= Nonvolatile Program Memory Size: 1024 KB, Used: 396407 bytes (38%)
  --= Processor Unique ID: 0x1A10590000C064540297DD0D
```

Notes:
- The Windows client needs `E:\proxmark5\ProxSpace\msys2\mingw64\bin` on PATH to start (see SKILL.md setup notes / open question).
- The `pm3` bash wrapper is not used by pm3run.py when `PM3_BIN` points at `proxmark3.exe`.
