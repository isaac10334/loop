pub fn mount(slot : @grants.Extensions, tasks : UInt) -> String {
  let opened = slot.open(2U)
  slot.drop()
  if opened {
    "Review \{tasks} tasks"
  } else {
    "Extension request refused"
  }
}
