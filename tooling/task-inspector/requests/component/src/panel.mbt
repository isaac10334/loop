pub fn diagnose(tasks : UInt, _unavailable : UInt, requested : UInt) -> String {
  if tasks == 0U {
    "No tasks"
  } else {
    "Requested operations: \{requested} across \{tasks} tasks"
  }
}
