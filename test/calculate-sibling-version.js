import { expect } from 'chai'
import { calculateSiblingVersion } from '../src/check-project/utils.js'

describe('calculateSiblingVersion', () => {
  it('preserves dotted prerelease identifiers for 0.0.x versions', () => {
    expect(calculateSiblingVersion('0.0.1-rc.0')).to.equal('~0.0.1-rc.0')
    expect(calculateSiblingVersion('0.0.1')).to.equal('~0.0.1')
    expect(calculateSiblingVersion('0.2.3')).to.equal('^0.2.0')
    expect(calculateSiblingVersion('1.2.3')).to.equal('^1.0.0')
  })
})
