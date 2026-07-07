import { ApiProperty } from '@nestjs/swagger'

export class Version {
  @ApiProperty({ description: 'Git commit hash', example: 'abc123def456' })
  commit!: string

  @ApiProperty({ description: 'Application version', example: 'v1.0.0' })
  version!: string
}
