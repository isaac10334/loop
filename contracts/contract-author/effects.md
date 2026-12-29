# Read a swatch

The host decides which keys the caller may open and rechecks the grant on
every read. A denied call fails without returning a color. The sample permits
only key 42. There is no storage, clock, network or process access.

The caller owns each returned swatch. Version 1 borrows it for a synchronous
read and permits repeated reads. The client drops the swatch exactly once.
The host releases any remaining handles on failure or cancellation. A failed
call cannot be retried on a disposed instance.
