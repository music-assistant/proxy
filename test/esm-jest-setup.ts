// Jest's --experimental-vm-modules ESM loader can race a CJS package's
// synchronous require('@nestjs/common' or '@nestjs/core') against this test
// file's own static import of the same (now pure-ESM) packages, which Node
// refuses as a require(esm) cycle. Importing them here, in their own setup
// step that completes before the test file's import graph begins, settles
// their module records first so later synchronous requires resolve cleanly.
import '@nestjs/common'
import '@nestjs/core'
