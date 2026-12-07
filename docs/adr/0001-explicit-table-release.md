# Release dining tables explicitly

CafeInn keeps a dining table occupied until an authorized staff member completes an explicit table-release action, which writes an audit record after confirming that no open order or unserved item blocks release. Payment, order cancellation, shift closing, and elapsed time never release a table. This chooses accurate occupancy and traceable end-of-service over automatic convenience.
