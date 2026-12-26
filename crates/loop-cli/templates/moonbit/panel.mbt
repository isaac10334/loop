pub fn diagnose(tasks : UInt, unavailable : UInt, _requested : UInt) -> String {
  let available = tasks - unavailable
  "Ready: \{available} of \{tasks} tasks"
}
