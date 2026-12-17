sub init()
  m.tipAnim = m.top.findNode("tipAnim")
end sub

function play() as void
  m.tipAnim.control = "start"
end function
