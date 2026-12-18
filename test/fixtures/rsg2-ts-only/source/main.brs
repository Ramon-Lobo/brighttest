' Mount boilerplate only; the app logic is in src/index.tsx.
sub main()
  screen = createObject("roSGScreen")
  port = createObject("roMessagePort")
  screen.setMessagePort(port)
  screen.createScene("BaseAppScene")
  screen.show()
  while true
    msg = wait(0, port)
    if type(msg) = "roSGScreenEvent" and msg.isScreenClosed() then return
  end while
end sub
