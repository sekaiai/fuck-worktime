import { IsString, Matches } from 'class-validator';

export class SubmitSmsDto {
  @IsString()
  @Matches(/^\d{4,8}$/, { message: '验证码格式不正确' })
  code!: string;
}
